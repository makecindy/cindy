// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/[sessionId]';
import { storeCachedListing } from '@/session/fileBrowserCache';

type GridProps = {
  data: Array<{ key: string; name: string }>;
  directoryKey: string;
  renderItem?: (info: { item: { key: string; name: string }; index: number }) => ReactNode;
};

const state = vi.hoisted(() => {
  const scopeHolder = { scope: '' };
  const listDir = vi.fn();
  const maker = {
    fetchRemoteMedia: vi.fn(),
    getSession: () => new Promise(() => {}),
    fileBrowser: {
      get cacheScope() { return scopeHolder.scope; },
      listDir,
      listAllFiles: async () => ({ files: [], truncated: false }),
    },
  };
  const deviceLink = {
    connectionEpoch: 0,
    connectionIssue: null,
    getPresenceAvailability: () => null,
    openLink: async () => {},
    status: 'online',
    subscribe: async () => {},
    unsubscribe: async () => {},
  };
  const router = {
    back: () => {}, canDismiss: () => false, canGoBack: () => false, dismiss: () => {}, dismissTo: () => {},
    goBack: () => {}, push: () => {}, replace: () => {},
  };
  const navigation = { addListener: () => () => {}, goBack: () => {}, isFocused: () => true };
  const auth = { accountGeneration: 1 };
  return {
    scopeHolder,
    focused: true,
    grid: null as GridProps | null,
    renderGridItems: false,
    rnImageCalls: 0,
    thumbUris: {} as Record<string, string | null>,
    syncActive: false,
    searchInput: { onChange: (_next: string) => {}, value: '' },
    listDir,
    resolvers: [] as Array<(value: unknown) => void>,
    params: { sessionId: 'task', deviceId: 'device', deviceName: 'Dev', relPath: '' } as Record<string, string>,
    sessions: [{ id: 'task', workingDir: '/repo' }] as Array<{ id: string; workingDir: string }>,
    maker: maker as unknown,
    deviceLink,
    router,
    navigation,
    auth,
  };
});

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  return {
    AccessibilityInfo: { announceForAccessibility: () => {} },
    ActivityIndicator: () => null,
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    FlatList: () => null,
    Image: () => {
      state.rnImageCalls += 1;
      return null;
    },
    Keyboard: { addListener: () => ({ remove: () => {} }), removeListener: () => {} },
    LayoutAnimation: {},
    Modal: () => null,
    Platform: { OS: 'android', select: (options: { android?: unknown }) => options.android },
    Pressable: ({ children, disabled, onPress, accessibilityLabel, testID }: {
      children?: ReactNode; disabled?: boolean; onPress?: () => void; accessibilityLabel?: string; testID?: string;
    }) => createElement('div', {
      'aria-label': accessibilityLabel, 'data-testid': testID, onClick: disabled ? undefined : onPress,
    }, children),
    RefreshControl: () => null,
    ScrollView: ({ children }: { children: ReactNode }) => createElement('div', null, children),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: view,
    TextInput: ({ testID, value, onChangeText }: {
      testID?: string; value?: string; onChangeText?: (next: string) => void;
    }) => {
      if (testID === 'files.searchInput') {
        state.searchInput.value = value ?? '';
        state.searchInput.onChange = onChangeText ?? (() => {});
      }
      return createElement('div', { 'data-testid': testID });
    },
    View: view,
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/AppText', async () => {
  const rn = await import('react-native');
  return { Text: rn.Text, TextInput: rn.TextInput };
});
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  const toolbar = ({ children }: { children?: ReactNode }) => children;
  toolbar.Button = () => null;
  return {
    Stack: { Screen: () => null, Toolbar: toolbar },
    useLocalSearchParams: () => state.params,
    useRouter: () => state.router,
    useNavigation: () => state.navigation,
    useIsFocused: () => state.focused,
    useFocusEffect: (callback: () => void | (() => void)) => {
      useEffect(() => {
        if (!state.focused) return undefined;
        return callback();
      }, [state.focused, callback]);
    },
  };
});
vi.mock('expo-router/react-navigation', async () => {
  const { createContext } = await import('react');
  return { HeaderHeightContext: createContext(null) };
});
vi.mock('@legendapp/list/react-native', async () => {
  const { createElement } = await import('react');
  return {
    LegendList: (props: GridProps) => {
      state.grid = props;
      return createElement('div', { 'data-testid': 'files.grid' },
        props.data.map((item, index) => (
          state.renderGridItems && props.renderItem
            ? createElement('div', { key: item.key }, props.renderItem({ item, index }))
            : createElement('div', { key: item.key }, item.name)
        )));
    },
  };
});
vi.mock('expo-image', async () => {
  const { createElement } = await import('react');
  return {
    Image: ({ contentFit, recyclingKey, source, transition }: {
      contentFit?: string;
      recyclingKey?: string;
      source?: { uri?: string };
      transition?: number;
    }) => createElement('img', {
      'data-content-fit': contentFit,
      'data-recycling-key': recyclingKey,
      'data-testid': 'files.expoImageThumb',
      'data-transition': String(transition),
      src: source?.uri,
    }),
  };
});
vi.mock('lucide-react-native', () => ({
  ...Object.fromEntries([
    'ArrowDownAZ', 'ArrowDownWideNarrow', 'Check', 'ChevronDown', 'ChevronLeft', 'ChevronRight', 'Copy', 'Database',
    'Ellipsis', 'Eye', 'File', 'FileArchive', 'FileAudio', 'FileChartColumn', 'FileCode', 'FileImage',
    'FileSpreadsheet', 'FileText', 'FileVideo', 'Folder', 'History', 'LayoutGrid', 'List', 'MessageSquarePlus',
    'Search', 'Share', 'X',
  ].map(key => [key, () => null])),
}));
vi.mock('expo-clipboard', () => ({
  getUrlAsync: async () => null, setImageAsync: async () => {}, setStringAsync: async () => {},
}));
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({
  SystemNavigationBack: () => null, useSystemNavigationBack: () => false,
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ width: 390, insets: { left: 0, right: 0 } }),
}));
vi.mock('@/components/MobilePrimitives', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/MobilePrimitives')>(),
  ScreenBackButton: () => null,
}));
vi.mock('@/components/ConnectionBanner', () => ({
  ConnectionBanner: () => null, useShowConnectionBanner: () => false,
}));
vi.mock('@/components/QuietSyncIndicator', () => ({
  QuietSyncIndicator: ({ active }: { active: boolean }) => {
    state.syncActive = active;
    return null;
  },
}));
vi.mock('@/device-link/AgentNetRefusalBanner', () => ({ AgentNetRefusalBanner: () => null }));
vi.mock('@/device-link/localNetworkStatus', () => ({ useLocalNetworkStatus: () => 'unknown' }));
vi.mock('@/device-link/remoteRetry', () => ({ withTransientRemoteRetry: (read: () => unknown) => read() }));
vi.mock('@/device-link/unresponsiveDevicesStore', () => ({
  useUnresponsiveDevices: () => new Set<string>(),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => state.deviceLink,
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => state.maker,
}));
vi.mock('@/device-link/fileBrowserWatch', () => ({ onFileBrowserWatchEvent: () => () => {} }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => state.auth }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessionDeviceId: () => null },
  useRemoteSessions: () => state.sessions,
}));
vi.mock('@/session/CindyMakeSessionGate', () => ({
  CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/session/FileTransferBusyNotice', () => ({ FileTransferBusyNotice: () => null }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/fileThumbnails', () => ({
  useFileThumbnail: (
    _maker: unknown,
    _workdir: string,
    relPath: string,
    _mtimeMs: number,
    enabled: boolean,
  ) => (enabled ? (state.thumbUris[relPath] ?? null) : null),
}));
vi.mock('@/session/fileBrowserGallery', () => ({
  buildFileBrowserGalleryImages: () => [],
  createFileBrowserMediaResolver: () => async () => ({}),
  remoteFileMediaUrl: () => '',
}));
vi.mock('@/session/attachments', () => ({ buildMobileRemoteFileAttachment: () => null }));
vi.mock('@/session/composerAttachmentInbox', () => ({
  queueComposerAnnotationSubmission: async () => {}, queueComposerAttachment: async () => {},
}));
vi.mock('@/session/fileBrowserExport', () => ({ exportRemoteFileToUrl: async () => '' }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: async () => '' }));
vi.mock('@/session/remoteMediaDiskCache', () => ({ imageMimeFromUrl: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens, monoFont: 'monospace',
    useTheme: () => ({ colors: tokens.darkColors }),
    useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.darkColors),
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, multiRemove: async () => {}, setItem: async () => {} },
}));

const entry = (name: string) => ({ name, relPath: name, type: 'file' as const, size: 1200, mtimeMs: 1 });
const entriesA = [entry('a.txt'), entry('b.txt'), entry('c.txt')];
const entriesB = [entry('a.txt'), entry('gone.txt')];
const namesA = ['a.txt', 'b.txt', 'c.txt'];

let root: Root;
let host: HTMLDivElement;

function node(testId: string) {
  return host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function names() {
  return state.grid?.data.map(item => item.name) ?? [];
}

async function settle() {
  await act(async () => {});
}

async function renderScreen() {
  await act(async () => { root.render(<Screen />); });
}

async function refocusAfter(blurredForMs: number) {
  state.focused = false;
  await renderScreen();
  act(() => { vi.advanceTimersByTime(blurredForMs); });
  state.focused = true;
  await renderScreen();
  await settle();
}

async function resolveListing(index: number, value: unknown) {
  const resolve = state.resolvers[index]!;
  await act(async () => { resolve(value); });
}

async function showCachedListing() {
  storeCachedListing(state.scopeHolder.scope, '/repo', '', entriesA);
  await renderScreen();
  await resolveListing(0, { entries: entriesA });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 0; });
  state.scopeHolder.scope += 'next';
  state.focused = true;
  state.grid = null;
  state.renderGridItems = false;
  state.rnImageCalls = 0;
  state.thumbUris = {};
  state.syncActive = false;
  state.searchInput = { onChange: () => {}, value: '' };
  state.params = { sessionId: 'task', deviceId: 'device', deviceName: 'Dev', relPath: '' };
  state.sessions = [{ id: 'task', workingDir: '/repo' }];
  state.resolvers = [];
  state.listDir.mockReset();
  state.listDir.mockImplementation(() => new Promise((resolve) => { state.resolvers.push(resolve); }));
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('files screen refocus revalidation', () => {
  it('reloads silently after a long blur and keeps the mounted grid and its rows until the fresh listing arrives', async () => {
    await showCachedListing();
    expect(state.listDir).toHaveBeenCalledTimes(1);
    const grid = node('files.grid');
    const firstRow = grid!.firstElementChild;
    const directoryKey = state.grid!.directoryKey;
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expect(node('files.grid')).toBe(grid);
    expect(grid!.firstElementChild).toBe(firstRow);
    expect(names()).toEqual(namesA);
    expect(state.grid!.directoryKey).toBe(directoryKey);
    expect(state.syncActive).toBe(false);
    await resolveListing(1, { entries: entriesB });
    expect(node('files.grid')).toBe(grid);
    expect(state.syncActive).toBe(false);
    expect(names()).toEqual(['a.txt', 'gone.txt']);
  });

  it('refetches at most once per refocus and never without a new refocus', async () => {
    await showCachedListing();
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(2);
    await resolveListing(1, { entries: entriesA });
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await renderScreen();
    expect(state.listDir).toHaveBeenCalledTimes(2);
    const directoryKey = state.grid!.directoryKey;
    state.maker = { ...state.maker as object };
    await renderScreen();
    await resolveListing(2, { entries: entriesA });
    expect(state.listDir).toHaveBeenCalledTimes(3);
    expect(state.grid!.directoryKey).toBe(directoryKey);
    await refocusAfter(500);
    expect(state.listDir).toHaveBeenCalledTimes(3);
  });

  it('skips a rapid push-pop refocus and reloads once the staleness window has passed', async () => {
    await showCachedListing();
    await refocusAfter(500);
    expect(state.listDir).toHaveBeenCalledTimes(1);
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(2);
    await resolveListing(1, { entries: entriesA });
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(3);
  });

  it('does not duplicate the mount load on the first focus', async () => {
    await showCachedListing();
    await refocusAfter(0);
    expect(state.listDir).toHaveBeenCalledTimes(1);
  });

  it('skips the refocus reload while the directory has no rows', async () => {
    await renderScreen();
    await resolveListing(0, { entries: [] });
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(1);
  });

  it('keeps an open search and its query across a refocus that revalidates the listing', async () => {
    await showCachedListing();
    await act(async () => { node('files.searchButton')!.click(); });
    await act(async () => { state.searchInput.onChange('report'); });
    expect(state.searchInput.value).toBe('report');
    expect(node('files.grid')).toBeNull();
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(2);
    await resolveListing(1, { entries: entriesB });
    expect(state.searchInput.value).toBe('report');
    expect(node('files.searchInput')).not.toBeNull();
    expect(node('files.searchCancel')).not.toBeNull();
    expect(node('files.grid')).toBeNull();
  });

  it('renders grid image thumbnails via expo-image with recyclingKey and transition 0', async () => {
    state.renderGridItems = true;
    state.thumbUris = {
      'photo.png': 'file:///cache/thumb-photo-1.webp',
      'pending.png': null,
    };
    const imageEntries = [entry('photo.png'), entry('pending.png')];
    storeCachedListing(state.scopeHolder.scope, '/repo', '', imageEntries);
    await renderScreen();
    await resolveListing(0, { entries: imageEntries });

    const thumbs = host.querySelectorAll<HTMLImageElement>('[data-testid="files.expoImageThumb"]');
    expect(thumbs).toHaveLength(1);
    expect(thumbs[0]!.getAttribute('src')).toBe('file:///cache/thumb-photo-1.webp');
    expect(thumbs[0]!.getAttribute('data-content-fit')).toBe('cover');
    expect(thumbs[0]!.getAttribute('data-recycling-key')).toBe('file:///cache/thumb-photo-1.webp');
    expect(thumbs[0]!.getAttribute('data-transition')).toBe('0');
    expect(state.rnImageCalls).toBe(0);

    state.thumbUris = {
      'photo.png': 'file:///cache/thumb-photo-2.webp',
      'pending.png': null,
    };
    await refocusAfter(11_000);
    await resolveListing(1, {
      entries: [
        { name: 'photo.png', relPath: 'photo.png', type: 'file' as const, size: 1200, mtimeMs: 2 },
        entry('pending.png'),
      ],
    });
    const updatedThumbs = host.querySelectorAll<HTMLImageElement>('[data-testid="files.expoImageThumb"]');
    expect(updatedThumbs).toHaveLength(1);
    expect(updatedThumbs[0]!.getAttribute('src')).toBe('file:///cache/thumb-photo-2.webp');
    expect(updatedThumbs[0]!.getAttribute('data-recycling-key')).toBe('file:///cache/thumb-photo-2.webp');
    expect(state.rnImageCalls).toBe(0);
  });
});
