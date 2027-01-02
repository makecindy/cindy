// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Screen from '../../app/files/[sessionId]';
import { storeCachedListing } from '@/session/fileBrowserCache';
import { saveFileBrowserPrefs } from '@/session/fileBrowserPrefs';
import { i18n } from '@/i18n';

type GridProps = {
  data: Array<{ key: string; name: string }>;
  directoryKey: string;
  ListEmptyComponent?: ReactNode;
  refreshControl?: ReactNode;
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
    gridCommitTexts: [] as string[],
    renderRows: false,
    saveFileAs: undefined as undefined | ((...args: unknown[]) => Promise<string>),
    deleted: [] as string[],
    exportFile: vi.fn(async (..._args: unknown[]) => ''),
    downloadShare: vi.fn(async (..._args: unknown[]) => ''),
    resolveFileMedia: vi.fn(async (..._args: unknown[]) => ({ url: '', mimeType: 'image/png' })),
    shareAsync: vi.fn(async (..._args: unknown[]) => {}),
    lightboxProps: null as null | Record<string, unknown>,
    captureBanner: false,
    banner: null as { error: string | null; onSync: () => void } | null,
    syncActive: false,
    searchInput: { onChange: (_next: string) => {}, value: '' },
    listDir,
    resolvers: [] as Array<(value: unknown) => void>,
    rejecters: [] as Array<(reason: unknown) => void>,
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
    ActivityIndicator: () => createElement('div', { 'data-testid': 'files.activityIndicator' }),
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    FlatList: ({ data, ListEmptyComponent, refreshControl }: { data: unknown[]; ListEmptyComponent?: ReactNode; refreshControl?: ReactNode }) =>
      createElement('div', { 'data-testid': 'files.listFixture' }, data.length === 0 ? ListEmptyComponent : null, refreshControl),
    Image: () => null,
    Keyboard: { addListener: () => ({ remove: () => {} }), removeListener: () => {} },
    LayoutAnimation: {},
    Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => visible ? createElement('div', null, children) : null,
    Platform: { OS: 'android', select: (options: { android?: unknown }) => options.android },
    Pressable: ({ children, disabled, onPress, onLongPress, accessibilityLabel, testID }: {
      children?: ReactNode; disabled?: boolean; onPress?: () => void; onLongPress?: () => void; accessibilityLabel?: string; testID?: string;
    }) => createElement('div', {
      'aria-label': accessibilityLabel, 'data-testid': testID, onClick: disabled ? undefined : onPress,
      onContextMenu: (event: { preventDefault(): void }) => { event.preventDefault(); if (!disabled) onLongPress?.(); },
    }, children),
    RefreshControl: ({ onRefresh, refreshing }: { onRefresh?: () => void; refreshing: boolean }) =>
      createElement('button', { 'data-testid': 'files.refreshFixture', 'data-refreshing': refreshing, onClick: onRefresh }),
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
  const { createElement, useLayoutEffect, useRef } = await import('react');
  return {
    LegendList: (props: GridProps & { renderItem?: (row: { item: { key: string; name: string }; index: number }) => ReactNode }) => {
      state.grid = props;
      const grid = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => { state.gridCommitTexts.push(grid.current?.textContent ?? ''); });
      return createElement('div', { 'data-testid': 'files.grid', ref: grid },
        props.data.length === 0 ? props.ListEmptyComponent : null,
        props.data.map((item, index) => state.renderRows && props.renderItem
          ? createElement('div', { key: item.key }, props.renderItem({ item, index }))
          : createElement('div', { key: item.key }, item.name)),
        props.refreshControl);
    },
  };
});
vi.mock('lucide-react-native', () => ({
  ...Object.fromEntries([
    'ArrowDownAZ', 'ArrowDownWideNarrow', 'Check', 'ChevronDown', 'ChevronLeft', 'ChevronRight', 'Copy', 'Database',
    'Download', 'Ellipsis', 'Eye', 'File', 'FileArchive', 'FileAudio', 'FileChartColumn', 'FileCode', 'FileImage',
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
vi.mock('@/platform/ModalContentArea', async () => ({ ModalContentArea: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ width: 390, insets: { left: 0, right: 0 } }),
}));
vi.mock('@/components/MobilePrimitives', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/MobilePrimitives')>(),
  ScreenBackButton: () => null,
}));
vi.mock('@/components/ConnectionBanner', () => ({
  ConnectionBanner: (props: { error: string | null; onSync: () => void }) => {
    state.banner = props;
    return null;
  },
  useShowConnectionBanner: (_status: string, error: string | null) => state.captureBanner && error !== null,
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
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: (props: Record<string, unknown>) => { state.lightboxProps = props; return null; } }));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/fileBrowserGallery', () => ({
  buildFileBrowserGalleryImages: vi.fn(() => []),
  remoteFileMediaUrl: vi.fn(() => ''),
}));
vi.mock('@/session/useFileBrowserMedia', () => ({ useFileBrowserMedia: () => (...args: unknown[]) => state.resolveFileMedia(...args) }));
vi.mock('expo-sharing', () => ({ shareAsync: (...args: unknown[]) => state.shareAsync(...args) }));
vi.mock('@/session/attachments', () => ({ buildMobileRemoteFileAttachment: () => null }));
vi.mock('@/session/composerAttachmentInbox', () => ({
  queueComposerAnnotationSubmission: async () => {}, queueComposerAttachment: async () => {},
}));
vi.mock('@/session/fileBrowserExport', () => ({ exportRemoteFileToUrl: (...args: unknown[]) => state.exportFile(...args) }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: (...args: unknown[]) => state.downloadShare(...args) }));
vi.mock('@/session/nativeFileSave', () => ({
  nativeFileSave: () => state.saveFileAs,
  safeSaveFileName: (name: string) => name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'file',
}));
vi.mock('expo-file-system', () => ({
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
        delete: () => { state.deleted.push(parentUri); },
      };
    }
    get exists() { return !state.deleted.includes(this.uri); }
    delete() { state.deleted.push(this.uri); }
  },
}));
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

async function rejectListing(index: number, reason: unknown) {
  const reject = state.rejecters[index]!;
  await act(async () => { reject(reason); });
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
  state.gridCommitTexts = [];
  state.captureBanner = false;
  state.banner = null;
  state.syncActive = false;
  state.searchInput = { onChange: () => {}, value: '' };
  state.params = { sessionId: 'task', deviceId: 'device', deviceName: 'Dev', relPath: '' };
  state.auth = { accountGeneration: 1 };
  state.sessions = [{ id: 'task', workingDir: '/repo' }];
  state.resolvers = [];
  state.rejecters = [];
  state.renderRows = false;
  state.saveFileAs = undefined;
  state.deleted = [];
  state.exportFile = vi.fn(async () => '');
  state.downloadShare = vi.fn(async () => '');
  state.resolveFileMedia = vi.fn(async () => ({ url: '', mimeType: 'image/png' }));
  state.shareAsync = vi.fn(async () => {});
  state.lightboxProps = null;
  state.listDir.mockReset();
  state.listDir.mockImplementation(() => new Promise((resolve, reject) => {
    state.resolvers.push(resolve);
    state.rejecters.push(reject);
  }));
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

  it('revalidates an empty directory silently after a long blur and shows the new rows', async () => {
    await renderScreen();
    expect(node('files.activityIndicator')).not.toBeNull();
    await resolveListing(0, { entries: [] });
    expect(node('files.activityIndicator')).toBeNull();
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expect(node('files.activityIndicator')).toBeNull();
    expect(state.syncActive).toBe(false);
    await resolveListing(1, { entries: entriesA });
    expect(names()).toEqual(namesA);
  });

  it('does not re-read an empty directory on an immediate refocus', async () => {
    await renderScreen();
    await resolveListing(0, { entries: [] });
    await refocusAfter(0);
    expect(state.listDir).toHaveBeenCalledTimes(1);
  });

  it('still revalidates a directory hydrated from cache after its first load failed', async () => {
    storeCachedListing(state.scopeHolder.scope, '/repo', '', entriesA);
    await renderScreen();
    await rejectListing(0, new Error('offline'));
    expect(state.listDir).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(namesA);
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expect(state.syncActive).toBe(false);
    await resolveListing(1, { entries: entriesB });
    expect(names()).toEqual(['a.txt', 'gone.txt']);
  });

  it('shows the loading indicator again when the directory changes in place after an empty listing', async () => {
    await renderScreen();
    await resolveListing(0, { entries: [] });
    state.params = { ...state.params, relPath: 'docs' };
    await renderScreen();
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expect(node('files.activityIndicator')).not.toBeNull();
    await resolveListing(1, { entries: entriesA });
    expect(node('files.activityIndicator')).toBeNull();
    expect(names()).toEqual(namesA);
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
});

async function renderDirectoryView(view: 'grid' | 'list', label: string) {
  const workdir = `/repo-empty-${view}-${label}`;
  state.sessions = [{ id: 'task', workingDir: workdir }];
  saveFileBrowserPrefs(workdir, { view, sort: 'name' });
  await renderScreen();
  expect(node(view === 'grid' ? 'files.grid' : 'files.listFixture')).not.toBeNull();
}

const emptyFolderText = () => i18n.t('files.browser.folderEmpty');
const emptySummaryText = () => i18n.t('files.presentation.grid.empty');

function expectNoEmptyClaim() {
  expect(host.textContent).not.toContain(emptyFolderText());
  expect(host.textContent).not.toContain(emptySummaryText());
}

function expectEmptyClaim() {
  expect(host.textContent).toContain(emptyFolderText());
  expect(node('files.summary')?.textContent).toBe(emptySummaryText());
}

describe('file directory empty-state accuracy', () => {
  it.each(['grid', 'list'] as const)('does not present a failed first listing as an empty folder in %s view', async view => {
    await renderDirectoryView(view, 'failure');
    expect(node('files.activityIndicator')).not.toBeNull();
    expectNoEmptyClaim();
    await rejectListing(0, new Error('directory unavailable'));
    expect(node('files.activityIndicator')).toBeNull();
    expectNoEmptyClaim();
    expect(state.listDir).toHaveBeenCalledTimes(1);
  });

  it.each(['grid', 'list'] as const)('shows an empty folder in %s view only after the manual retry returns an empty listing', async view => {
    await renderDirectoryView(view, 'retry');
    await rejectListing(0, new Error('directory unavailable'));
    await act(async () => { node('files.refreshFixture')!.click(); });
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expect(node('files.refreshFixture')!.getAttribute('data-refreshing')).toBe('true');
    expectNoEmptyClaim();
    await resolveListing(1, { entries: [] });
    expect(node('files.refreshFixture')!.getAttribute('data-refreshing')).toBe('false');
    expectEmptyClaim();
  });

  it('keeps a confirmed empty snapshot during silent refocus and clears the empty claim if revalidation fails', async () => {
    await renderDirectoryView('grid', 'revalidation');
    await resolveListing(0, { entries: [] });
    expectEmptyClaim();
    await refocusAfter(11_000);
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expectEmptyClaim();
    expect(node('files.activityIndicator')).toBeNull();
    await rejectListing(1, new Error('directory unavailable'));
    expectNoEmptyClaim();
    await act(async () => { node('files.refreshFixture')!.click(); });
    expectNoEmptyClaim();
    await resolveListing(2, { entries: entriesA });
    expect(names()).toEqual(namesA);
    expectNoEmptyClaim();
  });

  it('does not let a late empty listing from the old directory confirm the new directory', async () => {
    await renderDirectoryView('grid', 'directory-change');
    state.params = { ...state.params, relPath: 'docs' };
    await renderScreen();
    expect(state.listDir).toHaveBeenCalledTimes(2);
    await resolveListing(0, { entries: [] });
    expect(node('files.activityIndicator')).not.toBeNull();
    expectNoEmptyClaim();
    await rejectListing(1, new Error('directory unavailable'));
    expectNoEmptyClaim();
    await act(async () => { node('files.refreshFixture')!.click(); });
    await resolveListing(2, { entries: [] });
    expectEmptyClaim();
  });

  it('keeps an empty cached snapshot unconfirmed until the current directory read succeeds', async () => {
    const workdir = '/repo-empty-grid-cache';
    storeCachedListing(state.scopeHolder.scope, workdir, '', []);
    await renderDirectoryView('grid', 'cache');
    expect(node('files.activityIndicator')).not.toBeNull();
    expectNoEmptyClaim();
    await rejectListing(0, new Error('directory unavailable'));
    expectNoEmptyClaim();
    await act(async () => { node('files.refreshFixture')!.click(); });
    await resolveListing(1, { entries: [] });
    expectEmptyClaim();
  });


  it.each(['manual', 'refocus'] as const)('keeps empty unconfirmed during %s retry after failed revalidation until a new empty response', async mode => {
    await renderDirectoryView('grid', `after-confirmed-${mode}`);
    await resolveListing(0, { entries: [] });
    expectEmptyClaim();
    await refocusAfter(11_000);
    expectEmptyClaim();
    await rejectListing(1, new Error('directory unavailable'));
    expectNoEmptyClaim();
    if (mode === 'manual') {
      await act(async () => { node('files.refreshFixture')!.click(); });
      expect(node('files.refreshFixture')!.getAttribute('data-refreshing')).toBe('true');
    } else {
      await refocusAfter(11_000);
      expect(node('files.activityIndicator')).toBeNull();
    }
    expect(state.listDir).toHaveBeenCalledTimes(3);
    expectNoEmptyClaim();
    await resolveListing(2, { entries: [] });
    expectEmptyClaim();
  });

  it('does not clear a newer confirmed empty directory when the older directory fails late', async () => {
    await renderDirectoryView('grid', 'late-failure');
    state.params = { ...state.params, relPath: 'docs' };
    await renderScreen();
    expect(state.listDir).toHaveBeenCalledTimes(2);
    await resolveListing(1, { entries: [] });
    expectEmptyClaim();
    await rejectListing(0, new Error('old directory unavailable'));
    expectEmptyClaim();
  });

  it('does not reuse an old empty confirmation after the account-keyed screen remounts', async () => {
    await renderDirectoryView('grid', 'account-remount');
    await resolveListing(0, { entries: [] });
    expectEmptyClaim();
    state.auth = { accountGeneration: 2 };
    state.scopeHolder.scope += 'account';
    await act(async () => { root.render(<Screen key={state.auth.accountGeneration} />); });
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expect(node('files.activityIndicator')).not.toBeNull();
    expectNoEmptyClaim();
    await resolveListing(1, { entries: [] });
    expectEmptyClaim();
  });


  it.each(['account', 'cache-scope'] as const)('never commits the previous empty confirmation during a retained %s change', async boundary => {
    await renderDirectoryView('grid', `retained-${boundary}`);
    await resolveListing(0, { entries: [] });
    expectEmptyClaim();
    state.gridCommitTexts = [];
    if (boundary === 'account') state.auth = { accountGeneration: 2 };
    else state.scopeHolder.scope += 'replacement';
    state.maker = { ...state.maker as object };
    await renderScreen();
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expect(state.gridCommitTexts.length).toBeGreaterThan(0);
    expect(state.gridCommitTexts.every(text => !text.includes(emptyFolderText()))).toBe(true);
    expectNoEmptyClaim();
    await resolveListing(1, { entries: [] });
    expectEmptyClaim();
  });


  it('preserves the directory error and sync callback passed to the existing banner', async () => {
    state.captureBanner = true;
    await renderDirectoryView('grid', 'banner-error');
    await rejectListing(0, new Error('directory unavailable'));
    expect(state.banner?.error).toContain('directory unavailable');
    expectNoEmptyClaim();
    await act(async () => { state.banner!.onSync(); });
    expect(state.listDir).toHaveBeenCalledTimes(2);
    expectNoEmptyClaim();
    await resolveListing(1, { entries: [] });
    expectEmptyClaim();
  });

  it('does not promote an optimistic transient error to a visible banner or an empty claim', async () => {
    state.captureBanner = true;
    await renderDirectoryView('grid', 'transient-error');
    await rejectListing(0, new Error('[INVOKE_TIMEOUT] timed out'));
    expect(state.banner).toBeNull();
    expectNoEmptyClaim();
  });

});


describe('Android files screen save to phone', () => {
  it('offers Save to Phone in the file context menu and writes the exported original with cleanup', async () => {
    state.renderRows = true;
    state.saveFileAs = vi.fn().mockResolvedValue('saved');
    state.exportFile.mockResolvedValueOnce('https://oss.example.invalid/a.txt');
    state.downloadShare.mockResolvedValueOnce('file:///cache/share/tmp/a.txt');
    await showCachedListing();
    const cell = node('files.cell.a.txt');
    expect(cell).not.toBeNull();
    await act(async () => {
      cell!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const save = node('files.context.save');
    expect(save).not.toBeNull();
    expect(node('files.context.share')).not.toBeNull();
    await act(async () => {
      save!.click();
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(state.exportFile).toHaveBeenCalledOnce();
    expect(state.downloadShare).toHaveBeenCalledWith(
      'https://oss.example.invalid/a.txt', 'text/plain', 'a.txt', expect.any(AbortSignal),
    );
    expect(state.saveFileAs).toHaveBeenCalledExactlyOnceWith(
      'file:///cache/share/tmp/a.txt', 'a.txt', 'text/plain',
    );
    expect(state.deleted).toEqual(['file:///cache/share/tmp/a.txt', 'file:///cache/share/tmp']);
  });

  it('hides the context menu save action without the native bridge while keeping sharing', async () => {
    state.renderRows = true;
    await showCachedListing();
    const cell = node('files.cell.a.txt');
    await act(async () => {
      cell!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(node('files.context.save')).toBeNull();
    expect(node('files.context.share')).not.toBeNull();
  });

  it('offers and performs image Save to Phone in the file browser lightbox using latest remote media', async () => {
    state.renderRows = true;
    state.saveFileAs = vi.fn().mockResolvedValue('saved');
    state.resolveFileMedia.mockResolvedValueOnce({ url: 'file:///cache/pic-v2.png', mimeType: 'image/png' });
    state.downloadShare.mockResolvedValueOnce('file:///cache/share/img/pic.png');
    storeCachedListing(state.scopeHolder.scope, '/repo', '', [
      { name: 'pic.png', relPath: 'pic.png', type: 'file', size: 1200, mtimeMs: 1 },
    ]);
    await renderScreen();
    await resolveListing(0, { entries: [{ name: 'pic.png', relPath: 'pic.png', type: 'file', size: 1200, mtimeMs: 1 }] });
    const { buildFileBrowserGalleryImages } = await import('@/session/fileBrowserGallery');
    vi.mocked(buildFileBrowserGalleryImages).mockReturnValue([{
      key: 'file:pic.png', title: 'pic.png', url: '',
      payload: { kind: 'media', media: { kind: 'image', url: 'xdt-file://open?path=pic.png', previewable: false } },
    }] as never);
    const cell = node('files.cell.pic.png');
    expect(cell).not.toBeNull();
    await act(async () => { cell!.click(); });
    const props = state.lightboxProps as { onSaveFile?: (...args: unknown[]) => Promise<void> } | null;
    expect(props?.onSaveFile).toBeDefined();
    const { signal } = new AbortController();
    const media = { kind: 'image', url: 'xdt-file://open?path=pic.png', title: 'pic.png', previewable: false };
    await act(async () => {
      await props!.onSaveFile!(media, 'file:///cache/pic-stale.png', 'image/png', signal);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    expect(state.resolveFileMedia).toHaveBeenCalledExactlyOnceWith(media, { latest: true, signal });
    expect(state.downloadShare).toHaveBeenCalledExactlyOnceWith('file:///cache/pic-v2.png', 'image/png', 'pic.png', signal);
    expect(state.saveFileAs).toHaveBeenCalledExactlyOnceWith('file:///cache/share/img/pic.png', 'pic.png', 'image/png');
  });

  it('revalidates with latest: true before sharing an image from the file browser lightbox', async () => {
    state.renderRows = true;
    state.resolveFileMedia.mockResolvedValueOnce({ url: 'file:///cache/pic-v2.png', mimeType: 'image/png' });
    state.downloadShare.mockResolvedValueOnce('file:///cache/share/img/pic-v2.png');
    storeCachedListing(state.scopeHolder.scope, '/repo', '', [
      { name: 'pic.png', relPath: 'pic.png', type: 'file', size: 1200, mtimeMs: 1 },
    ]);
    await renderScreen();
    await resolveListing(0, { entries: [{ name: 'pic.png', relPath: 'pic.png', type: 'file', size: 1200, mtimeMs: 1 }] });
    const { buildFileBrowserGalleryImages } = await import('@/session/fileBrowserGallery');
    vi.mocked(buildFileBrowserGalleryImages).mockReturnValue([{
      key: 'file:pic.png', title: 'pic.png', url: '',
      payload: { kind: 'media', media: { kind: 'image', url: 'xdt-file://open?path=pic.png', previewable: false } },
    }] as never);
    const cell = node('files.cell.pic.png');
    expect(cell).not.toBeNull();
    await act(async () => { cell!.click(); });
    const props = state.lightboxProps as { onShareImage?: (...args: unknown[]) => Promise<void> } | null;
    expect(props?.onShareImage).toBeDefined();
    const media = { kind: 'image', url: 'xdt-file://open?path=pic.png', title: 'pic.png', previewable: false };
    await act(async () => {
      await props!.onShareImage!(media, 'file:///cache/pic-stale.png', 'image/png');
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    expect(state.resolveFileMedia).toHaveBeenCalledExactlyOnceWith(media, { latest: true });
    expect(state.downloadShare).toHaveBeenCalledExactlyOnceWith('file:///cache/pic-v2.png', 'image/png', 'pic.png');
    expect(state.shareAsync).toHaveBeenCalledExactlyOnceWith('file:///cache/share/img/pic-v2.png', { mimeType: 'image/png' });
  });
});

it('lets the user reload a directory after the app on the other computer is opened again', async () => {
  state.captureBanner = true;
  await renderScreen();
  await rejectListing(0, new Error('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED'));
  expect(state.banner?.error).toBe('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED');
  const { onSync } = state.banner!;
  state.banner = null;
  await act(async () => { onSync(); });
  await resolveListing(1, { entries: entriesA });
  expect(names()).not.toHaveLength(0);
  expect(state.banner).toBeNull();
});

it('reads the task again from the banner when the app was not running before the task was known', async () => {
  state.captureBanner = true;
  state.sessions = [];
  const maker = state.maker as { getSession: () => Promise<unknown> };
  const original = maker.getSession;
  try {
    const getSession = vi.fn().mockRejectedValueOnce(new Error('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED'))
      .mockResolvedValue({ id: 'task', workingDir: '/repo' });
    maker.getSession = getSession;
    await renderScreen();
    await settle();
    expect(state.banner?.error).toBe('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED');
    expect(state.listDir).not.toHaveBeenCalled();
    await act(async () => { state.banner!.onSync(); });
    await settle();
    expect(getSession).toHaveBeenCalledTimes(2);
    await resolveListing(0, { entries: entriesA });
    expect(names()).not.toHaveLength(0);
  } finally {
    maker.getSession = original;
  }
});
