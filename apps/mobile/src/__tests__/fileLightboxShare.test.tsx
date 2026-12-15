// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageLightboxProps } from '@/session/ImageLightbox';
import Preview from '../../app/files/preview/[sessionId]';
import FileBrowser from '../../app/files/[sessionId]';

const h = vi.hoisted(() => ({
  listDir: vi.fn(), shareTemp: vi.fn(), shareAsync: vi.fn(), completed: Promise.resolve(),
  generation: 1, device: 'host', preview: false, focused: true, width: 800,
}));

vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ onPress, children, testID }: { onPress?(): void; children?: ReactNode; testID?: string }) =>
    <button data-testid={testID} onClick={onPress}>{children}</button>,
  Modal: () => null,
  ActivityIndicator: () => null,
  RefreshControl: () => null,
  FlatList: ({ data, renderItem }: { data: { relPath: string }[]; renderItem(row: { item: unknown; index: number }): ReactNode }) =>
    data.map((item, index) => <div key={item.relPath}>{renderItem({ item, index })}</div>),
  Platform: { OS: 'android' },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: h.width, height: 640 }),
}));
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  const router = {};
  return {
    Stack: { Screen: () => null },
    useIsFocused: () => h.focused,
    useLocalSearchParams: () => ({ deviceId: h.device, sessionId: 'task', relPath: h.preview ? 'README.md' : '' }),
    useRouter: () => router,
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]),
  };
});
vi.mock('react-i18next', () => {
  const value = { t: (key: string) => key, i18n: { language: 'en' } };
  return { useTranslation: () => value };
});
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'en' } }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.darkColors }), useThemedStyles: () => ({}) };
});
vi.mock('lucide-react-native', () => Object.fromEntries(
  'ArrowDownAZ ArrowDownWideNarrow Check ChevronDown ChevronRight Copy Ellipsis Eye Folder History LayoutGrid List MessageSquarePlus Search Share X'
    .split(' ').map(key => [key, () => null])));
vi.mock('expo-clipboard', () => ({}));
vi.mock('@/platform/AdaptiveWindowContext', async () => ({
  GeometryContext: (await import('react')).createContext(null),
  useAdaptiveWindow: () => ({ width: h.width, height: 640, insets: { left: 0, right: 0 }, regions: [] }),
}));
vi.mock('@/platform/ModalContentArea', () => ({ ModalContentArea: () => null }));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({ usesNativeStackHeader: () => false }));
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ useSystemNavigationBack: () => true, SystemNavigationBack: () => null }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => () => {} }));
vi.mock('@/utils/backGuard', () => ({}));
vi.mock('@/components/FileTypeIcon', () => ({}));
vi.mock('@/components/FileTypeTile', () => ({ FileTypeTile: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({}));
vi.mock('@/components/ConnectionBanner', () => ({ useShowConnectionBanner: () => false }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/device-link/AgentNetRefusalBanner', () => ({ AgentNetRefusalBanner: () => null }));
vi.mock('@/device-link/unresponsiveDevicesStore', () => ({ useUnresponsiveDevices: () => new Set() }));
vi.mock('@/auth/AuthContext', () => {
  const auth = { get accountGeneration() { return h.generation; } };
  return { useAuth: () => auth };
});
vi.mock('@/device-link/selfHostedRelayRouting', () => ({}));
vi.mock('@/device-link/DeviceLinkContext', () => {
  const link = { openLink: async () => {}, status: 'online', getPresenceAvailability: () => true,
    subscribe: async () => {}, unsubscribe: async () => {} };
  return { useDeviceLink: () => link };
});
vi.mock('@/device-link/localNetworkStatus', () => ({ useLocalNetworkStatus: () => 'available' }));
vi.mock('@/device-link/fileBrowserWatch', () => ({ onFileBrowserWatchEvent: () => () => {} }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = { fileBrowser: {
    listDir: h.listDir,
    readFile: async () => ({ ok: true, data: { content: '![a.png](https://example.invalid/a.png)', mtimeMs: 1 } }),
  } };
  return { useMobileMakerTransport: () => maker };
});
vi.mock('@/session/remoteSessionStore', () => {
  const sessions = [{ id: 'task', workingDir: '/project' }];
  return { useRemoteSessions: () => sessions };
});
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/fileBrowserCache', () => ({
  getCachedListingSync: () => [], storeCachedListing: () => {}, getCachedPreviewText: () => null, storeCachedPreviewText: () => {},
}));
vi.mock('@/session/fileBrowserPrefs', () => {
  const prefs = () => ({ view: 'grid', sort: 'name' });
  return { readFileBrowserPrefsSync: prefs, readFileBrowserPrefs: async () => prefs() };
});
vi.mock('@/session/fileBrowserActions', () => ({ shareMimeForFileName: () => 'image/png' }));
vi.mock('@/device-link/useDeviceLinkActions', () => {
  const link = { openLink: async () => {} };
  return { useDeviceLinkActions: () => link };
});
vi.mock('expo-file-system', () => ({}));
vi.mock('@/session/TextDocumentPreview', () => ({}));
vi.mock('@/session/PdfDocumentPreview', () => ({}));
vi.mock('@/session/ModelDocumentPreview', () => ({}));
vi.mock('@/session/DiagramDocumentPreview', () => ({}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));
vi.mock('expo-image', () => ({}));
vi.mock('react-native-webview', () => ({}));
vi.mock('@/session/HtmlBrowserChrome', () => ({ HtmlBrowserChrome: () => null }));
vi.mock('@/session/HtmlFileReader', () => ({}));
vi.mock('@/session/HtmlPreviewLoading', () => ({}));
vi.mock('@/session/HtmlWebsiteBrowser', () => ({}));
vi.mock('@/session/NativeVideoPlayer', () => ({}));
vi.mock('@/session/mediaPlayerWebView', () => ({}));
vi.mock('@/session/mobileHtmlPreview', () => ({}));
vi.mock('@/session/remoteAbsFileFetch', () => ({}));
vi.mock('@/session/useHtmlSnapshot', () => ({ useHtmlSnapshot: () => ({}) }));
vi.mock('@/session/MarkdownFileReader', () => ({
  MarkdownFileReader: ({ onImagePress }: { onImagePress(index: number): void }) =>
    <button data-testid="markdown" onClick={() => onImagePress(0)} />,
}));
vi.mock('@/session/fileBrowserExport', () => ({}));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({}));
vi.mock('@/session/FileTransferBusyNotice', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({ useFileThumbnail: () => null }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: h.shareTemp }));
vi.mock('expo-sharing', () => ({ shareAsync: h.shareAsync }));
vi.mock('@/session/ImageLightbox', () => ({
  ImageLightbox: ({ images, initialUrl, onShareImage, onClose }: ImageLightboxProps) => {
    const image = images.find(item => item.url === initialUrl)!;
    const share = () => {
      h.completed = Promise.resolve().then(() =>
        onShareImage!(image.payload.media, `https://example.invalid/${image.title}`, 'image/png'),
      );
    };
    return (
      <>
        <button data-testid="share" onClick={share} />
        <button data-testid="close" onClick={onClose} />
      </>
    );
  },
}));

afterEach(() => {
  cleanup();
  h.focused = true;
  h.generation = 1;
  h.device = 'host';
  h.preview = false;
  h.width = 800;
  vi.clearAllMocks();
  h.shareTemp.mockReset();
});

async function start(preview: boolean) {
  const pending = Promise.withResolvers<string | null>();
  h.shareTemp.mockReturnValueOnce(pending.promise);
  h.preview = preview;
  const entries = (preview ? ['README.md'] : ['a.png', 'b.png']).map(name => ({ type: 'file', name, relPath: name, mtimeMs: 1, size: 1 }));
  h.listDir.mockResolvedValue(entries);
  const Screen = preview ? Preview : FileBrowser;
  const view = render(<Screen />);
  const tap = (id: string) => act(async () => { fireEvent.click(view.getByTestId(id)); });
  await view.findByTestId(preview ? 'markdown' : 'files.cell.a.png');
  await tap(preview ? 'markdown' : 'files.cell.a.png');
  await tap('share');
  const [uri, mime, fileName, signal] = h.shareTemp.mock.calls[0];
  expect([uri, mime, fileName]).toEqual(['https://example.invalid/a.png', 'image/png', preview ? 'a.png' : undefined]);
  const completed = h.completed;
  const finish = async () => {
    pending.resolve('file:///temp/a.png');
    await completed;
  };
  return { finish, view, tap, Screen, signal };
}

describe.each(['grid', 'markdown'])('%s image sharing', source => {
  it.each(['close', 'blur and refocus', 'unmount', 'change account', 'change device'])(
    'drops an unfinished download after %s', async action => {
      const { finish, view, tap, Screen, signal } = await start(source === 'markdown');
      if (action === 'close') await tap('close');
      if (action === 'unmount') view.unmount();
      if (action === 'change account') { h.generation++; view.rerender(<Screen />); }
      if (action === 'change device') { h.device = 'other'; view.rerender(<Screen />); }
      if (action === 'blur and refocus') {
        h.focused = false;
        view.rerender(<Screen />);
        h.focused = true;
        view.rerender(<Screen />);
      }
      await finish();
      expect(h.shareAsync).not.toHaveBeenCalled();
      expect(signal?.aborted).toBe(true);
    },
  );

  it('keeps sharing the original image through a window resize', async () => {
    const { finish, Screen, view } = await start(source === 'markdown');
    h.width = 390;
    view.rerender(<Screen />);
    await finish();
    expect(h.shareAsync.mock.calls).toEqual([['file:///temp/a.png', { mimeType: 'image/png' }]]);
  });
});

it('does not open a second share sheet for the previous gallery', async () => {
  const { finish, tap } = await start(false);
  await tap('close');
  h.shareTemp.mockResolvedValueOnce('file:///temp/b.png');
  await tap('files.cell.b.png');
  await tap('share');
  await h.completed;
  await finish();
  expect(h.shareAsync.mock.calls).toEqual([['file:///temp/b.png', { mimeType: 'image/png' }]]);
});
