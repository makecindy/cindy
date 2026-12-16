// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { drainComposerAttachments } from '@/session/composerAttachmentInbox';
import type { ImageLightboxProps } from '@/session/ImageLightbox';
import FileBrowser from '../../app/files/[sessionId]';

const h = vi.hoisted(() => ({
  listDir: vi.fn(), push: vi.fn(), navigate: vi.fn(), focused: true,
}));

vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ onPress, children, testID }: { onPress?(): void; children?: ReactNode; testID?: string }) =>
    <button data-testid={testID} onClick={onPress}>{children}</button>,
  Modal: () => null,
  RefreshControl: () => null,
  FlatList: ({ data, renderItem }: { data: { relPath: string }[]; renderItem(row: { item: unknown }): ReactNode }) =>
    data.map(item => <div key={item.relPath}>{renderItem({ item })}</div>),
  Platform: { OS: 'android' },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 800, height: 640 }),
}));
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('react-native')).View }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: ({ onChangeText, value }: { onChangeText(query: string): void; value: string }) =>
    <input value={value} onChange={event => onChangeText(event.currentTarget.value)} />,
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useLocalSearchParams: () => ({ deviceId: 'host', sessionId: 'task' }),
    useRouter: () => ({ navigate: h.navigate }),
    useIsFocused: () => h.focused,
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]),
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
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
  useAdaptiveWindow: () => ({ width: 800, height: 640, insets: { left: 0, right: 0 }, regions: [] }),
}));
vi.mock('@/platform/ModalContentArea', () => ({ ModalContentArea: () => null }));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({ usesNativeStackHeader: () => false }));
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({ useSystemNavigationBack: () => true, SystemNavigationBack: () => null }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => h.push }));
vi.mock('@/utils/backGuard', () => ({}));
vi.mock('@/components/FileTypeIcon', () => ({}));
vi.mock('@/components/FileTypeTile', () => ({}));
vi.mock('@/components/MobilePrimitives', () => ({}));
vi.mock('@/components/ConnectionBanner', () => ({ useShowConnectionBanner: () => false }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/device-link/AgentNetRefusalBanner', () => ({ AgentNetRefusalBanner: () => null }));
vi.mock('@/device-link/unresponsiveDevicesStore', () => ({ useUnresponsiveDevices: () => new Set() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({}));
vi.mock('@/device-link/DeviceLinkContext', () => {
  const link = { openLink: async () => {}, status: 'online', getPresenceAvailability: () => true,
    subscribe: async () => {}, unsubscribe: async () => {} };
  return { useDeviceLink: () => link };
});
vi.mock('@/device-link/localNetworkStatus', () => ({ useLocalNetworkStatus: () => 'available' }));
vi.mock('@/device-link/fileBrowserWatch', () => ({ onFileBrowserWatchEvent: () => () => {} }));
vi.mock('@/device-link/useMobileMakerTransport', () => {
  const maker = { fileBrowser: { listDir: h.listDir } };
  return { useMobileMakerTransport: () => maker };
});
vi.mock('@/session/remoteSessionStore', () => {
  const sessions = [{ id: 'task', workingDir: '/project' }];
  return { useRemoteSessions: () => sessions };
});
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/fileBrowserCache', () => ({
  getCachedListingSync: () => [], storeCachedListing: () => {},
  loadAllFilesIndex: async () => ({ files: ['first/photo-a.png', 'second/photo-b.png', 'photo.md'] }),
}));
vi.mock('@/session/fileBrowserPrefs', () => {
  const prefs = () => ({ view: 'grid', sort: 'name' });
  return { readFileBrowserPrefsSync: prefs, readFileBrowserPrefs: async () => prefs() };
});
vi.mock('@/session/fileBrowserActions', () => ({}));
vi.mock('@/session/fileBrowserExport', () => ({}));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({
  FileBrowserSegmentedControl: ({ onChange }: { onChange(mode: string): void }) =>
    <button data-testid="files.searchMode.content" onClick={() => onChange('content')} />,
}));
vi.mock('@/session/FileTransferBusyNotice', () => ({}));
vi.mock('@/session/fileThumbnails', () => ({}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({}));
vi.mock('@/session/ImageLightbox', () => ({
  ImageLightbox: ({ images, initialUrl, extraActions }: ImageLightboxProps) => {
    const image = images.find(item => item.url === initialUrl)!;
    return <button data-testid="preview" onClick={() => extraActions?.find(item => item.key === 'sendToSession')!.onPress(image)}>
      {image.title}
    </button>;
  },
}));

afterEach(() => {
  cleanup();
  h.focused = true;
  drainComposerAttachments('task');
  vi.clearAllMocks();
});

async function search() {
  const first = Promise.withResolvers<unknown>();
  h.listDir.mockImplementation(async (_root, path) => path === 'first' ? first.promise : []);
  const view = render(<FileBrowser />);
  const tap = (id: string) => act(async () => { fireEvent.click(view.getByTestId(id)); });
  await tap('files.searchButton');
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'photo' } });
  await tap('files.result.photo-a.png');
  expect(h.listDir).toHaveBeenCalledWith('/project', 'first');
  return { first, view, tap };
}

it('keeps the later search image and its composer attachment when the first lookup finishes last', async () => {
  const { first, view, tap } = await search();
  await tap('files.result.photo-b.png');
  expect(view.getByTestId('preview').textContent).toBe('photo-b.png');
  await act(async () => first.resolve([]));
  await tap('preview');
  expect(h.navigate).toHaveBeenCalledOnce();
  expect(drainComposerAttachments('task').map(item => item.path)).toEqual(['/project/second/photo-b.png']);
});

it.each(['cancel', 'document', 'blur', 'new query', 'mode change'])('does not reopen the old image after %s', async action => {
  const { first, view, tap } = await search();
  if (action === 'cancel') await tap('files.searchCancel');
  if (action === 'document') {
    await tap('files.result.photo.md');
    expect(h.push).toHaveBeenCalledWith(expect.objectContaining({
      pathname: '/files/preview/[sessionId]', params: expect.objectContaining({ relPath: 'photo.md' }),
    }));
  }
  if (action === 'new query') fireEvent.change(view.getByRole('textbox'), { target: { value: 'other' } });
  if (action === 'mode change') await tap('files.searchMode.content');
  if (action === 'blur') { h.focused = false; view.rerender(<FileBrowser />); }
  await act(async () => first.reject(new Error('Not found')));
  expect(view.queryByTestId('preview')).toBeNull();
});

it('does not open the first image while a more recent lookup is pending', async () => {
  const { first, view, tap } = await search();
  const second = Promise.withResolvers<unknown>();
  h.listDir.mockImplementationOnce(() => second.promise);
  await tap('files.result.photo-b.png');
  await act(async () => first.resolve([]));
  expect(view.queryByTestId('preview')).toBeNull();
  await act(async () => second.resolve([{ type: 'file', relPath: 'second/photo-b.png', mtimeMs: 17 }]));
  expect(view.getByTestId('preview').textContent).toBe('photo-b.png');
});

it('still opens the current image when its metadata request fails', async () => {
  const { first, view } = await search();
  await act(async () => first.reject(new Error('Not found')));
  expect(view.getByTestId('preview').textContent).toBe('photo-a.png');
});
