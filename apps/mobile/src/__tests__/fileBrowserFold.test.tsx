// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/AdaptiveWindowContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { drainComposerAttachments } from '@/session/composerAttachmentInbox';
import FileBrowser from '../../app/files/[sessionId]';

const h = vi.hoisted(() => ({
  listDir: vi.fn(), navigate: vi.fn(), copy: vi.fn(), platform: 'android',
}));

vi.mock('react-native', () => {
  type Props = { children?: ReactNode; testID?: string; style?: unknown; onPress?(): void; onLongPress?(): void };
  const View = ({ children, testID, style, onPress, onLongPress }: Props) => {
    const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
    const { left, width, paddingLeft, paddingRight } = Object.assign({}, ...[resolved].flat(Infinity));
    return <div data-id={testID} style={{ left, width, paddingLeft, paddingRight }}
      onClick={onPress && ((event) => { event.stopPropagation(); onPress(); })}
      onContextMenu={onLongPress}>{children}</div>;
  };
  return {
    View, Pressable: View, ScrollView: View, RefreshControl: () => null,
    Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? children : null,
    FlatList: ({ data, numColumns, renderItem }: { data: { key: string }[]; numColumns?: number;
      renderItem(row: { item: unknown }): ReactNode }) => <div data-columns={numColumns}>
        {data.map(item => <div key={item.key}>{renderItem({ item })}</div>)}</div>,
    Platform: { get OS() { return h.platform; } },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 760, height: 720 }),
  };
});
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('react-native')).View }));
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).View }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'en' } }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: tokens.darkColors }),
    useThemedStyles: (make: (colors: typeof tokens.darkColors) => unknown) => make(tokens.darkColors) };
});
vi.mock('lucide-react-native', () => Object.fromEntries(
  'ArrowDownAZ ArrowDownWideNarrow Check ChevronDown ChevronRight Copy Ellipsis Eye Folder History LayoutGrid List MessageSquarePlus Search Share'
    .split(' ').map(key => [key, () => null])));
vi.mock('expo-clipboard', () => ({ setStringAsync: h.copy }));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ sessionId: 'task', deviceId: 'host', relPath: 'art' }),
  useRouter: () => ({ navigate: h.navigate }), useFocusEffect: () => {},
}));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({ usesNativeStackHeader: () => false }));
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ useSystemNavigationBack: () => true, SystemNavigationBack: () => null }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => vi.fn() }));
vi.mock('@/utils/backGuard', () => ({}));
vi.mock('@/components/FileTypeIcon', () => ({ pickFileIcon: () => () => null }));
vi.mock('@/components/FileTypeTile', () => ({ FileTypeTile: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({}));
vi.mock('@/components/ConnectionBanner', () => ({ useShowConnectionBanner: () => false }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/device-link/AgentNetRefusalBanner', () => ({ AgentNetRefusalBanner: () => null }));
vi.mock('@/device-link/unresponsiveDevicesStore', () => ({ useUnresponsiveDevices: () => new Set() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({}));
vi.mock('@/device-link/DeviceLinkContext', () => {
  const link = { openLink: async () => {}, status: 'online', getPresenceAvailability: () => true };
  return { useDeviceLink: () => link };
});
vi.mock('@/device-link/localNetworkStatus', () => ({ useLocalNetworkStatus: () => 'available' }));
vi.mock('@/device-link/fileBrowserWatch', () => ({}));
vi.mock('@/device-link/remoteRetry', () => ({ withTransientRemoteRetry: (run: () => unknown) => run() }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = { fileBrowser: { listDir: h.listDir } };
  return { useMobileMakerTransport: () => maker };
});
vi.mock('@/session/remoteSessionStore', () => {
  const sessions = [{ id: 'task', workingDir: '/project' }];
  return { useRemoteSessions: () => sessions };
});
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/fileBrowserCache', () => ({ getCachedListingSync: () => [], storeCachedListing: () => {} }));
vi.mock('@/session/fileBrowserPrefs', () => {
  const prefs = () => ({ view: 'grid', sort: 'name' });
  return { readFileBrowserPrefsSync: prefs, readFileBrowserPrefs: async () => prefs(), saveFileBrowserPrefs: () => {} };
});
vi.mock('@/session/fileBrowserGallery', () => ({ buildFileBrowserGalleryImages: () => [], createFileBrowserMediaResolver: () => null }));
vi.mock('@/session/fileBrowserActions', () => ({}));
vi.mock('@/session/fileBrowserExport', () => ({}));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({}));
vi.mock('@/session/FileTransferBusyNotice', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/ImageLightbox', () => ({}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({}));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
  h.listDir.mockResolvedValue(['a', 'b', 'c', 'd', 'e'].map(name => ({
    type: 'file', relPath: 'art/' + name + '.png', size: 42, mtimeMs: 0,
  })));
});
afterEach(() => {
  act(() => root.unmount());
  drainComposerAttachments('task');
  h.platform = 'android';
  vi.clearAllMocks();
});

const tablet: WindowGeometry = {
  width: 760, height: 720, insets: { left: 8, right: 16, top: 24, bottom: 12 },
  regularWidth: true, regularHeight: true, barEdge: 'none', regions: [], reservedRegionsSupported: true,
};
const fold = (x: number): WindowGeometry => ({ ...tablet, regions: [{ kind: 'division', x, y: 0, width: 24, height: 720 }] });
const render = (geometry: WindowGeometry) => act(async () => {
  root.render(<GeometryContext.Provider value={geometry}><FileBrowser /></GeometryContext.Provider>);
});
const element = (id: string) => host.querySelector<HTMLElement>('[data-id="' + id + '"]')!;
const hold = (id: string) => act(() => { element(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
const tap = (id: string) => act(async () => { element(id).click(); });
const grid = () => {
  const { paddingLeft, paddingRight } = element('files.screen').style;
  return [parseFloat(paddingLeft) || 0, parseFloat(paddingRight) || 0,
    Number(host.querySelector<HTMLElement>('[data-columns]')?.dataset.columns), parseFloat(element('files.cell.c.png').style.width)];
};

it('moves the file grid off a separating hinge and reflows existing entries without relisting', async () => {
  await render(tablet);
  expect(grid()).toEqual([0, 0, 5, 131]);
  await render(fold(364));
  expect(grid()).toEqual([380, 0, 3, 100]);
  await render(fold(600));
  expect(grid()).toEqual([0, 144, 4, 131]);
  await render(tablet);
  expect(grid()).toEqual([0, 0, 5, 131]);
  expect(h.listDir).toHaveBeenCalledTimes(1);
});

it('keeps the selected image and its action menu together as the wider side changes', async () => {
  await render(fold(364));
  hold('files.cell.c.png');
  await render(fold(600));
  const menu = element('files.contextMenuOverlay').firstElementChild as HTMLElement;
  expect(menu.style.left).toBe('28px');
  expect(menu.style.width).toBe('552px');
  await tap('files.context.send');
  expect(drainComposerAttachments('task')).toMatchObject([{ path: '/project/art/c.png', size: 42 }]);
  expect(h.navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    pathname: '/sessions/[sessionId]', params: expect.objectContaining({ sessionId: 'task', deviceId: 'host' }),
  }));
});

it('keeps the folder menu, list actions and copy path on the usable side', async () => {
  await render(fold(600));
  await tap('files.titleMenuButton');
  const menu = element('files.titleMenuOverlay').firstElementChild as HTMLElement;
  expect(menu.style.left).toBe('28px');
  await tap('files.menu.view.list');
  hold('files.row.b.png');
  await render(fold(210));
  expect(element('files.screen').style.paddingLeft).toBe('226px');
  await tap('files.context.copy');
  expect(h.copy).toHaveBeenCalledExactlyOnceWith('/project/art/b.png');
});

it('leaves the unpartitioned phone and a horizontal fold at their full safe width', async () => {
  await render({ ...tablet, width: 390, regularWidth: false, insets: { ...tablet.insets, left: 0, right: 0 } });
  expect(grid()).toEqual([0, 0, 3, 111]);
  await render({ ...tablet, regions: [{ kind: 'division', x: 0, y: 340, width: 760, height: 24 }] });
  expect(grid()).toEqual([0, 0, 5, 131]);
  h.platform = 'ios';
  await render(fold(364));
  expect(grid()).toEqual([0, 0, 5, 131]);
});
