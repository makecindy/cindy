// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withMediaTransferStage } from '@/session/attachmentFailure';
import { RemoteAttachmentPreview } from '@/session/RemoteAttachmentPreview';

const h = vi.hoisted(() => ({
  alert: vi.fn(),
  download: vi.fn(),
  share: vi.fn(),
}));

vi.mock('react-native', () => ({
  ActivityIndicator: () => el('span', null, 'loading'),
  Platform: { OS: 'ios' },
  Pressable: ({ children, onPress, disabled, testID }: any) =>
    el('button', { onClick: onPress, disabled, 'data-testid': testID }, children),
  StatusBar: () => null,
  StyleSheet: { create: (s: any) => s, absoluteFill: {} },
  View: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: any) => el('div', null, children),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-file-system', () => ({
  File: class {
    exists = false;
    delete() {}
  },
}));
vi.mock('expo-sharing', () => ({ shareAsync: h.share }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ FileWarning: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children) }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: { pressed: {} } }));
vi.mock('@/theme', () => ({
  iconSize: { xl: 24 },
  iconStroke: { regular: 1.5 },
  radius: { pill: 999 },
  spacing: { lg: 16, md: 12 },
  textStyles: { body: {}, footnote: {} },
  useTheme: () => ({ colors: {}, mode: 'light' }),
}));
vi.mock('@/session/NativePreviewModal', () => ({
  NativePreviewModal: ({ children }: any) => el('div', null, children),
}));
vi.mock('@/session/usePreviewChromeFrame', () => ({
  usePreviewChromeFrame: () => ({ documentContentTop: 0 }),
}));
vi.mock('@/session/PreviewChrome', () => ({
  PreviewFooter: () => null,
  PreviewHeader: ({ actions }: any) => el('div', null, actions?.map((a: any) =>
    el('button', { key: a.key, disabled: a.disabled, onClick: a.onPress, 'data-testid': 'header-' + a.key }, a.label))),
}));
vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => el('div', null, 'pdf') }));
vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => el('div', null, 'model') }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => el('div', null, 'video') }));
vi.mock('@/session/AudioAttachmentPlayer', () => ({ AudioAttachmentPlayer: () => el('div', null, 'audio') }));
vi.mock('@/session/mediaPlayerWebView', () => ({ RemoteMediaPlayerWebView: () => el('div', null, 'web') }));
vi.mock('@/session/BotGroupTextAttachmentPreview', () => ({
  BotGroupTextAttachmentPreview: () => el('div', null, 'text'),
  botGroupTextAttachmentPreviewKind: () => null,
}));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/messagePayload', () => ({ buildMediaPayload: () => ({}) }));
vi.mock('@/session/videoCompat', () => ({ isIosUnplayableWebm: () => false }));
vi.mock('@/session/nativeInformationalAlert', () => ({ presentNativeInformationalAlert: h.alert }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: h.download }));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: () => {} }));
vi.mock('@/debug/fileDiagnostics', () => ({ resolvedUrlKind: () => 'http' }));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  root = createRoot(container);
  h.alert.mockReset();
  h.download.mockReset().mockResolvedValue('file:///tmp/share.bin');
  h.share.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
});

it.each([
  ['prepare', withMediaTransferStage(new Error('META_ERROR'), 'prepare'), 'files.preview.prepareFailed'],
  ['upload', withMediaTransferStage(new Error('EXPORT_ERROR'), 'upload'), 'files.preview.uploadFailed'],
  ['download', withMediaTransferStage(new Error('FETCH_ERROR'), 'download'), 'files.preview.downloadStageFailed'],
  ['offline', withMediaTransferStage(new Error('NOT_CONNECTED'), 'prepare'), 'message.lightbox.deviceOffline'],
  ['missing', withMediaTransferStage(new Error('MEDIA_SOURCE_MISSING'), 'prepare'), 'files.presentation.preview.failure.notFound'],
  ['agent-net', withMediaTransferStage(new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE'), 'upload'), 'message.lightbox.agentNetUnavailable'],
] as const)('shows the specific reason key when loading fails at %s', async (_label, error, key) => {
  await act(async () => {
    root.render(el(RemoteAttachmentPreview, {
      embedded: true,
      name: 'archive.bin',
      resolve: async () => { throw error; },
      onClose: () => {},
    }));
  });
  expect(container.textContent).toContain(key);
});

it.each([
  ['prepare', withMediaTransferStage(new Error('META_ERROR'), 'prepare'), 'files.preview.prepareFailed'],
  ['upload', withMediaTransferStage(new Error('EXPORT_ERROR'), 'upload'), 'files.preview.uploadFailed'],
  ['offline', new Error('NOT_CONNECTED'), 'message.lightbox.deviceOffline'],
] as const)('alerts the specific reason key when share resolve fails at %s', async (_label, error, key) => {
  await act(async () => {
    root.render(el(RemoteAttachmentPreview, {
      embedded: true,
      name: 'clip.mp4',
      mediaKind: 'video',
      resolve: async () => ({ url: 'https://fixture.invalid/preview.mp4', mimeType: 'video/mp4' }),
      resolveForShare: async () => { throw error; },
      onClose: () => {},
    }));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="header-share"]')!.click();
  });
  expect(h.alert).toHaveBeenCalledWith(key);
  expect(h.share).not.toHaveBeenCalled();
});

it('alerts download stage failure when share download returns null and ignores cancellation', async () => {
  h.download.mockResolvedValueOnce(null);
  await act(async () => {
    root.render(el(RemoteAttachmentPreview, {
      embedded: true,
      name: 'archive.bin',
      resolve: async () => ({ url: 'https://fixture.invalid/archive.bin', mimeType: 'application/octet-stream' }),
      onClose: () => {},
    }));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="header-share"]')!.click();
  });
  expect(h.alert).toHaveBeenCalledWith('files.preview.downloadStageFailed');

  h.alert.mockClear();
  await act(async () => {
    root.render(el(RemoteAttachmentPreview, {
      embedded: true,
      name: 'clip.mp4',
      mediaKind: 'video',
      resolve: async () => ({ url: 'https://fixture.invalid/preview.mp4', mimeType: 'video/mp4' }),
      resolveForShare: async () => { throw new Error('FILE_PEER_CANCELLED'); },
      onClose: () => {},
    }));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="header-share"]')!.click();
  });
  expect(h.alert).not.toHaveBeenCalled();
});
