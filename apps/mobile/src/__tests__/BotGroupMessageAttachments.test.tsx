// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolveRemoteMediaFn } from '@/session/remoteMedia';
import { openBrowserAsync } from 'expo-web-browser';
import { shareAsync } from 'expo-sharing';
import { downloadRemoteMediaShareTemp } from '@/session/remoteMediaDiskCacheExpo';
import { chatMessageAttachments, type ChatMessage } from '@/chat/chatServerClient';
import { Alert, Platform } from 'react-native';
import { motionDuration } from '@/theme/tokens';

vi.mock('react-native-reanimated', async () => ({
  default: { View: (await import('react-native')).View },
}));

vi.mock('@/platform/gestureHandler', () => {
  const chain = (): any => new Proxy({}, { get: (_target, key) => key === 'then' ? undefined : () => chain() });
  return { GestureDetector: ({ children }: { children: unknown }) => children, Gesture: { LongPress: chain } };
});
vi.mock('react-native-webview', () => ({ WebView: () => null }));
const platformState = vi.hoisted(() => ({
  os: 'ios',
  saveFileAs: undefined as undefined | ((...args: unknown[]) => Promise<string>),
  lightboxOnSaveFile: undefined as undefined | ((...args: unknown[]) => unknown),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name?: string) => name === 'CindyIncomingShare' && platformState.saveFileAs
    ? { saveFileAs: platformState.saveFileAs }
    : null,
  requireNativeViewManager: () => () => null,
}));
vi.mock('@/session/NativeVideoPlayer', async () => {
  const { createElement } = await import('react');
  return { NativeVideoPlayer: ({ url }: { url?: string }) => createElement('div', { 'data-testid': 'nativeVideoPlayer', 'data-url': url }) };
});
vi.mock('@/session/AudioAttachmentPlayer', async () => {
  const { createElement } = await import('react');
  return {
    AudioAttachmentPlayer: ({ name, source }: { name: string; source: { url: string; mimeType?: string } | null }) =>
      createElement('div', { 'data-testid': 'audioAttachmentPlayer', 'data-name': name, 'data-url': source?.url ?? '', 'data-mime': source?.mimeType ?? '' }),
  };
});
vi.mock('@/i18n/locales/es', () => ({ default: {} }));
vi.mock('@/i18n/locales/fr', () => ({ default: {} }));
vi.mock('@/i18n/locales/de', () => ({ default: {} }));
vi.mock('@/i18n/locales/pt-PT', () => ({ default: {} }));
vi.mock('@/i18n/locales/pt-BR', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-Hant-x-lzh', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-Hans-x-lzh', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-CN', () => ({ default: {} }));
vi.mock('@/i18n/locales/zh-TW', () => ({ default: {} }));
vi.mock('@/i18n/locales/ja', () => ({ default: {} }));
vi.mock('@/i18n/locales/ko', () => ({ default: {} }));

const imageEvents = vi.hoisted(() => new Map<string, { onLoad: (event: unknown) => void; onError: () => void; onDisplay: () => void; transition: number }>());
const cachedImagePaths = vi.hoisted(() => new Map<string, string>());
const nativeTextRoots = vi.hoisted(() => new Map<string, {
  selectable: boolean;
  onTextLayout?: (event: { nativeEvent: { lines: string[] } }) => void;
  onMenuAction?: (event: { nativeEvent: { target: number; start: number; end: number } }) => void;
  onSideChatMenuAction?: (event: { nativeEvent: { target: number; start: number; end: number } }) => void;
}>());
const horizontalScroll = vi.hoisted(() => ({ current: undefined as any }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn(async () => ({})) }));
vi.mock('react-native', async () => {
  const React = await import('react');
  const view = ({ children, testID, accessibilityLabel, onPress, onContextMenu, style, paragraphIndent, paragraphFirstLineIndent }: any) => {
    const flat = Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
    return React.createElement('div', {
      'data-testid': testID, 'data-transition-duration': flat.transitionDuration,
      'data-paragraph-indent': paragraphIndent, 'data-first-line-indent': paragraphFirstLineIndent,
      'aria-label': accessibilityLabel, onClick: onPress, onContextMenu, style: flat,
    }, children);
  };
  const pressable = ({ onLongPress, disabled, ...props }: any) => view({
    ...props,
    onPress: disabled ? undefined : props.onPress,
    onContextMenu: (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!disabled) onLongPress?.();
    },
  });
  class Value { constructor(public value: number) {} interpolate() { return 0; } setValue() {} stopAnimation() {} }
  return {
    View: view, Text: view, Pressable: pressable, ScrollView: (props: any) => {
      if (props.horizontal) horizontalScroll.current = props;
      return view(props);
    }, Modal: () => null,
    Image: Object.assign(view, { getSize() {} }), ActivityIndicator: view,
    Animated: { Value, View: view, Text: view, createAnimatedComponent: (c: any) => c,
      timing: () => ({ start() {}, stop() {} }), loop: () => ({ start() {}, stop() {} }), sequence: () => ({ start() {}, stop() {} }) },
    Platform: { get OS() { return platformState.os; }, set OS(value: string) { platformState.os = value; }, select: (s: any) => s.ios ?? s.default },
    StyleSheet: { create: (s: any) => s, flatten: (s: any) => s, hairlineWidth: 1 },
    Easing: { linear: (n: number) => n, bezier: () => (n: number) => n },
    AccessibilityInfo: {}, Alert: { alert: vi.fn() }, Linking: {}, StatusBar: {}, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Dimensions: { get: () => ({ width: 402, height: 874, scale: 3, fontScale: 1 }), addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 402, height: 874, scale: 3, fontScale: 1 }),
  };
});
vi.mock('lucide-react-native', () => ({
  Mail: () => null, CalendarDays: () => null, Folder: () => null, ChartColumn: () => null, Info: () => null, Clock: () => null, MapPin: () => null, Coffee: () => null, Users: () => null, Star: () => null,
  Image: () => null, ImageOff: () => null, Database: () => null, FileArchive: () => null, FileAudio: () => null, FileChartColumn: () => null,
  FileCode: () => null, FileImage: () => null, FileSpreadsheet: () => null, FileText: () => null, FileVideo: () => null,
  ArrowLeftRight: () => null, ArrowUp: () => null, Bot: () => null, Check: () => null, ChevronDown: () => null, ChevronRight: () => null, ChevronUp: () => null, Circle: () => null, CircleAlert: () => null, CircleCheck: () => null, CircleDashed: () => null, CircleMinus: () => null, CircleStop: () => null, CircleX: () => null, Copy: () => null, Ellipsis: () => null, ExternalLink: () => null, File: () => null, Ghost: () => null, Layers: () => null, ListTodo: () => null, LoaderCircle: () => null, PencilLine: () => null, RefreshCw: () => null, Send: () => null, Share: () => null, Sparkles: () => null, Split: () => null, Timer: () => null, Trash2: () => null, TriangleAlert: () => null, Undo2: () => null, X: () => null,
}));
vi.mock('react-native-svg', () => ({ default: () => null, Circle: () => null }));
vi.mock('react-native-uitextview', async () => {
  const { createElement } = await import('react');
  const { Text } = await import('react-native');
  return { UITextView: ({ children, ...props }: any) => {
    if (props.uiTextView && props.testID) nativeTextRoots.set(props.testID, props);
    return createElement('span', {
      'data-uitextview': props.uiTextView ? 'root' : 'span',
    }, createElement(Text, props, children));
  } };
});
vi.mock('expo-image', async () => {
  const { createElement } = await import('react');
  return { Image: Object.assign(({ source, onLoad, onError, onDisplay, transition, style }: any) => {
    imageEvents.set(source.uri, { onLoad, onError, onDisplay, transition });
    const frame = Object.assign({}, ...[style].flat().filter(Boolean));
    return createElement('img', { src: source.uri, 'data-cache-key': source.cacheKey, 'data-width': frame.width, 'data-height': frame.height });
  }, { getCachePathAsync: async (key: string) => cachedImagePaths.get(key) ?? null }) };
});
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), useFocusEffect: vi.fn(), useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'offline', connectionEpoch: 0, getPresenceAvailability: () => false,
    invoke: vi.fn(), openLink: vi.fn() }),
  subscribeRemoteBotChanges: () => () => {},
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: ({ children }: { children: unknown }) => children, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/session/NativePreviewModal', () => ({ NativePreviewModal: ({ children }: { children: unknown }) => children }));
vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({ documentContentTop: 0 }) }));
vi.mock('@/session/PreviewChrome', async () => {
  const { createElement } = await import('react');
  return {
    PreviewFooter: () => null,
    PreviewHeader: ({ actions }: { actions?: Array<{ key: string; label: string; onPress(): void; disabled?: boolean }> }) =>
      createElement('div', null, ...(actions ?? []).map(action => createElement('button', {
        key: action.key, 'data-testid': 'preview.action.' + action.key, disabled: action.disabled,
        onClick: action.onPress,
      }, action.label))),
  };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = new Proxy({}, { get: () => '#777777' });
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors, mode: 'light' }), useThemedStyles: (make: any) => make(colors) };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text, MAX_FONT_SIZE_MULTIPLIER: 2 }));
const auth = vi.hoisted(() => ({ accountGeneration: 1, user: undefined as { id: string } | undefined }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/session/usePluginResultCard', () => ({ usePluginResultCard: () => ({}), useSessionPluginResource: () => ({ title: 'Art' }) }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: vi.fn() }));
const motion = vi.hoisted(() => ({ reduced: true }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => motion.reduced }));
vi.mock('@/session/expandedBlockMemory', () => ({ useFoldableExpandedState: () => [false, vi.fn()] }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: () => null, showActionMenu: vi.fn(), usesNativePullDownMenu: () => false, usesSystemActionMenu: () => false }));
vi.mock('@/session/MobileComposerInputRow', () => ({ MobileComposerInputRow: () => null, MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT: 0, MOBILE_COMPOSER_CONTROL_SIZE: 44 }));
vi.mock('@/session/ImageLightbox', async () => {
  const { createElement, useEffect, useState } = await import('react');
  return { ImageLightbox: ({ images, initialImageKey, initialUrl, resolveOpaqueSource, onResolveRemoteMedia, onSaveFile }: any) => {
    platformState.lightboxOnSaveFile = onSaveFile;
    const entry = images.find((item: any) => item.key === initialImageKey);
    const [url, setUrl] = useState(resolveOpaqueSource ? '' : initialUrl);
    useEffect(() => {
      if (resolveOpaqueSource && !entry?.renderDocument) void onResolveRemoteMedia({ url: initialUrl }, {}).then((value: any) => setUrl(value.url));
    }, []);
    if (entry?.renderDocument) return entry.renderDocument();
    return createElement('div', { 'data-testid': 'lightbox', 'data-url': url, 'data-image-key': initialImageKey });
  } };
});
const savedGroupFile = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('@/chat/chatServerFileCache', () => ({ readChatServerFile: savedGroupFile }));
vi.mock('@/session/McpAppCard', () => ({ McpAppCard: () => null }));
vi.mock('@/session/mermaidWebView', () => ({ MermaidDiagram: () => null }));
vi.mock('@/session/mathWebView', () => ({ MathFormulaWebView: () => null }));
vi.mock('@/session/mediaPlayerWebView', () => ({ RemoteMediaPlayerWebView: () => null }));
vi.mock('@/session/BotGroupTextAttachmentPreview', async () => {
  const React = await import('react');
  return {
    botGroupTextAttachmentPreviewKind: (name: string) => /\.html?$/.test(name) ? 'html' : /\.md$/.test(name) ? 'markdown' : /\.json$/.test(name) ? 'json' : /\.txt$/.test(name) ? 'text' : null,
    BotGroupTextAttachmentPreview: ({ fileName, kind, resolveDeviceMedia }: any) => {
      const [url, setUrl] = React.useState('');
      React.useEffect(() => {
        void resolveDeviceMedia({}, {}).then((value: any) => setUrl(value.url));
      }, []);
      return React.createElement('div', {
        'data-testid': 'groupChat.server.textAttachmentPreview', 'data-url': url, 'data-kind': kind,
      }, fileName);
    },
  };
});
vi.mock('@/session/MessageActionSheet', () => ({ MessageActionSheet: () => null }));
vi.mock('@/session/AuthorizationMessageCard', () => ({ AuthorizationMessageCard: () => null }));
vi.mock('@/session/CompanionMessageActions', () => ({ CompanionMessageActions: () => null }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionMessageCard: () => null }));
vi.mock('@/session/PendingSendBubble', () => ({ PendingSendBubble: () => null }));
vi.mock('@/session/remoteSessionStore', () => ({
  useRemoteDeviceIdentity: () => null, useRemoteSessionMessages: () => [], useRemoteSessionTitles: () => undefined,
}));
vi.mock('@/device-link/remoteStatus', () => ({ describeAgentAuthError: () => null }));
vi.mock('@/plugins/PluginCardActions', () => ({ PluginCardActions: () => null }));
vi.mock('@/session/sessionOutbox', () => ({ outboxItemAttachments: () => [] }));
vi.mock('@cindy/device-link', async () => ({
  ...await import('../../../../packages/device-link/src/attachmentOssRef'),
  ...await import('../../../../packages/device-link/src/peerAttachment'),
  ...await import('../../../../packages/device-link/src/sharedTaskPeer'),
  ...await import('../../../../packages/device-link/src/filePeer'),
  ...await import('../../../../packages/device-link/src/fileTransferPolicy'),
  ...await import('../../../../packages/device-link/src/remoteResources'),
}));
vi.mock('@/session/messageActions', async (original) => ({ ...await original<object>(), copyMessageText: vi.fn(), writeClipboardText: vi.fn() }));

import { BotGroupMessageAttachments, botGroupAttachmentRuns } from '@/session/BotGroupMessageAttachments';
import { AttachmentStrip, MarkdownBody, MessagePayloadModal, messageAttachmentPages } from '@/session/MessageRenderer';
import { i18n } from '@/i18n';
import { buildFilePayload, buildMediaPayload } from '@/session/messagePayload';
import { ChatFilePathContext } from '@/session/chatFilePathContext';
import { MessageLoadingImage } from '@/session/MessageLoadingImage';
import { buildMessageContentLayout } from '@/session/messageContentLayout';
import { MessageContentLongPressContext } from '@/session/messageContentLongPress';
import { HorizontalSwipeClaimContext } from '@/session/horizontalSwipeClaim';
import { SelectionQuoteContext } from '@/session/selectionQuote';
import { __testing as mediaCacheTesting } from '@/chat/chatServerMediaCache';
import { invalidateMobileAuthOwnerForSwitch, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getActiveNativeModalCount, hasActiveNativeModal } from '@/session/nativeModalPresentation';
import { presentNativeInformationalAlert } from '@/session/nativeInformationalAlert';
import { collectGarbage, countAlive } from './fixtures/collectGarbage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; host?.remove(); host = undefined; });

const imageUrl = 'xdt-image://cache/group-picture.png';
const thumbnailUrl = 'https://example.invalid/group-thumbnail.png';
const resolveMedia = vi.fn<ResolveRemoteMediaFn>(async (_media, options) => ({
  url: options?.front ? imageUrl : thumbnailUrl, previewable: true, mimeType: 'image/png',
  ossKey: 'thumbnail', size: 10, expiresAt: '',
}));

beforeEach(() => { platformState.os = 'ios'; platformState.saveFileAs = undefined; platformState.lightboxOnSaveFile = undefined; resolveMedia.mockClear(); imageEvents.clear(); cachedImagePaths.clear(); nativeTextRoots.clear(); vi.mocked(openBrowserAsync).mockClear(); vi.mocked(Alert.alert).mockReset(); });

async function renderAttachment(messageId: string) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
    messageId,
    align: 'right',
    attachments: [{ id: 'attachment', size: 10, path: null, category: 'image', name: 'group-picture.png', url: imageUrl, mimeType: 'image/png' }],
    onResolveRemoteMedia: resolveMedia,
  })));
  return host;
}

it('pages same-name photos, documents and video in order without fetching on open', () => {
  const photo = buildMediaPayload({ kind: 'image', url: imageUrl, previewable: false }, 'same.png');
  const video = buildMediaPayload({ kind: 'video', url: 'https://example.invalid/clip.mp4', previewable: true }, 'clip.mp4');
  const pages = messageAttachmentPages([
    photo, buildFilePayload('notes.pdf', '/docs/notes.pdf'),
    buildFilePayload('same.png', '/docs/same.png'), video,
  ], [], resolveMedia, vi.fn());
  expect(pages.map(page => page.title)).toEqual(['same.png', 'notes.pdf', 'same.png', 'clip.mp4']);
  expect(new Set(pages.map(page => page.key)).size).toBe(4);
  expect(pages[0]).toMatchObject({ url: imageUrl });
  expect(pages[1]).toMatchObject({ ownsHorizontalPan: true });
  expect(pages[2]).toMatchObject({ payload: { media: {
    kind: 'image', url: 'xdt-file://open?path=%2Fdocs%2Fsame.png', previewable: false,
  } } });
  expect(pages[3]).toMatchObject({ payload: video });
  expect(resolveMedia).not.toHaveBeenCalled();
});

it('resolves image and document previews from source paths when attachment titles omit extensions', async () => {
  const imageUrl = 'xdt-file://open?path=D%3A%5Cdocs%5C01-%E5%B0%81%E9%9D%A2.png';
  const rawWindowsImage = 'D:\\docs\\#2\\02-起因.png';
  const markdownUrl = 'xdt-file://open?path=%2Fdocs%2F%E6%96%87%E6%A1%88.md';
  const pdfUrl = 'xdt-file://open?path=%2Fdocs%2Fguide.pdf';
  const videoUrl = 'xdt-file://open?path=%2Fdocs%2Fdemo.mp4';
  const pages = messageAttachmentPages([
    buildFilePayload('贴图1-封面', imageUrl),
    buildFilePayload('贴图2-起因', rawWindowsImage),
    buildFilePayload('发布说明', pdfUrl),
    buildFilePayload('演示录像', videoUrl),
    buildFilePayload('贴图文案', markdownUrl),
  ], [], resolveMedia, vi.fn());

  expect(pages[0]).toMatchObject({
    title: '贴图1-封面',
    url: imageUrl,
    payload: { kind: 'media', media: { kind: 'image', url: imageUrl, previewable: false } },
  });
  expect(pages[1]).toMatchObject({
    title: '贴图2-起因',
    url: `xdt-file://open?path=${encodeURIComponent(rawWindowsImage)}`,
    payload: { kind: 'media', media: { kind: 'image', url: `xdt-file://open?path=${encodeURIComponent(rawWindowsImage)}`, previewable: false } },
  });
  expect(pages[2]).toMatchObject({ title: 'guide.pdf', ownsHorizontalPan: true });
  expect(pages[3]).toMatchObject({ title: 'demo.mp4', video: true });
  expect(pages[4]).toMatchObject({ title: '文案.md' });

  resolveMedia.mockResolvedValueOnce({ url: 'file:///tmp/copy.png', ossKey: '', mimeType: 'image/png', size: 10, expiresAt: '', previewable: true });
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () => root!.render(createElement(MessagePayloadModal, {
    payload: buildFilePayload('贴图1-封面', imageUrl),
    onClose: vi.fn(),
    onResolveRemoteMedia: resolveMedia,
  })));
  expect(host.querySelector('[data-testid="lightbox"]')?.getAttribute('data-url')).toBe('file:///tmp/copy.png');

  resolveMedia.mockResolvedValueOnce({ url: 'file:///tmp/copy.md', ossKey: '', mimeType: 'text/markdown', size: 10, expiresAt: '', previewable: true });
  await act(async () => root!.render(createElement(MessagePayloadModal, {
    payload: buildFilePayload('贴图文案', markdownUrl),
    onClose: vi.fn(),
    onResolveRemoteMedia: resolveMedia,
  })));
  expect(host.querySelector('[data-testid="groupChat.server.textAttachmentPreview"]')?.getAttribute('data-kind')).toBe('markdown');
});

it('lets resolved audio/webm MIME refine WebM file previews in modals and attachment pages', async () => {
  const audioWebmUrl = 'xdt-file://open?path=%2Faudio%2Fvoice.webm';
  const videoWebmUrl = 'xdt-file://open?path=%2Fvideo%2Fclip.webm';
  host = document.createElement('div');
  root = createRoot(host);

  resolveMedia.mockResolvedValueOnce({ url: 'file:///tmp/voice-titled.webm', ossKey: '', mimeType: 'audio/webm', size: 10, expiresAt: '', previewable: true });
  await act(async () => root!.render(createElement(MessagePayloadModal, {
    payload: buildFilePayload('voice.webm', audioWebmUrl),
    onClose: vi.fn(),
    onResolveRemoteMedia: resolveMedia,
  })));
  expect(host.querySelector('[data-testid="audioAttachmentPlayer"]')?.getAttribute('data-url')).toBe('file:///tmp/voice-titled.webm');
  expect(host.querySelector('[data-testid="nativeVideoPlayer"]')).toBeNull();

  resolveMedia.mockResolvedValueOnce({ url: 'file:///tmp/voice-untitled.webm', ossKey: '', mimeType: 'audio/webm; codecs=opus', size: 10, expiresAt: '', previewable: true });
  await act(async () => root!.render(createElement(MessagePayloadModal, {
    payload: buildFilePayload('语音留言', 'xdt-file://open?path=%2Faudio%2Fnote.webm'),
    onClose: vi.fn(),
    onResolveRemoteMedia: resolveMedia,
  })));
  expect(host.querySelector('[data-testid="audioAttachmentPlayer"]')?.getAttribute('data-name')).toBe('note.webm');
  expect(host.querySelector('[data-testid="audioAttachmentPlayer"]')?.getAttribute('data-url')).toBe('file:///tmp/voice-untitled.webm');
  expect(host.querySelector('[data-testid="nativeVideoPlayer"]')).toBeNull();

  resolveMedia.mockResolvedValueOnce({ url: 'file:///tmp/clip.webm', ossKey: '', mimeType: 'video/webm', size: 10, expiresAt: '', previewable: true });
  await act(async () => root!.render(createElement(MessagePayloadModal, {
    payload: buildFilePayload('演示片段', videoWebmUrl),
    onClose: vi.fn(),
    onResolveRemoteMedia: resolveMedia,
  })));
  expect(host.querySelector('[data-testid="nativeVideoPlayer"]')?.getAttribute('data-url')).toBe('file:///tmp/clip.webm');
  expect(host.querySelector('[data-testid="audioAttachmentPlayer"]')).toBeNull();

  const [page] = messageAttachmentPages([buildFilePayload('语音留言', audioWebmUrl)], [], resolveMedia, vi.fn());
  if (!page || !('renderDocument' in page)) throw new Error('Expected a WebM document page');
  expect(page.renderDocument).toBeTypeOf('function');
  resolveMedia.mockResolvedValueOnce({ url: 'file:///tmp/page-voice.webm', ossKey: '', mimeType: 'audio/webm', size: 10, expiresAt: '', previewable: true });
  await act(async () => root!.render(page.renderDocument()));
  expect(host.querySelector('[data-testid="audioAttachmentPlayer"]')?.getAttribute('data-url')).toBe('file:///tmp/page-voice.webm');
  expect(host.querySelector('[data-testid="nativeVideoPlayer"]')).toBeNull();
});

describe('group image attachments outside LegendList (#5278)', () => {
  it.each(['image', 'file'] as const)('opens the message menu from the %s attachment responder while preserving preview taps', async (kind) => {
    const openMenu = vi.fn();
    const openPreview = vi.fn();
    host = document.createElement('div');
    root = createRoot(host);
    await act(async () => root!.render(createElement(MessageContentLongPressContext.Provider, { value: openMenu },
      createElement(AttachmentStrip, {
        attachments: [{ kind, name: kind === 'image' ? 'picture.png' : 'brief.pdf', uri: kind === 'image' ? imageUrl : 'file:///brief.pdf', previewable: true }],
        messageKey: 'menu-message', align: 'left', layout: buildMessageContentLayout({ screenWidth: 402 }),
        usePreviewState: useState, onOpen: openPreview, onResolveRemoteMedia: resolveMedia,
      }),
    )));
    const attachment = host.querySelector('[aria-label]') as HTMLElement;
    expect(attachment).not.toBeNull();
    act(() => attachment.click());
    expect(openPreview).toHaveBeenCalledTimes(1);
    act(() => attachment.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    expect(openMenu).toHaveBeenCalledTimes(1);
    expect(openPreview).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['none', false, true],
    ['disk', false, true],
    ['memory', false, false],
    ['none', true, false],
  ] as const)('uses a single Android fade over the displayed image (cache=%s, reduced=%s)', (cacheType, reduced, fades) => {
    const previous = Platform.OS;
    Platform.OS = 'android';
    motion.reduced = reduced;
    host = document.createElement('div');
    root = createRoot(host);
    const uri = 'https://example.invalid/animated.png';
    try {
      act(() => root!.render(createElement(MessageLoadingImage, {
        source: { uri }, recyclingKey: uri, style: { width: 280, height: 180 },
      })));
      const image = imageEvents.get(uri)!;
      const cover = () => host!.querySelector<HTMLElement>('[data-testid="message.mediaThumbCover"]');
      const loading = () => host!.querySelector('[data-testid="message.mediaThumbLoading"]');
      expect(image.transition).toBe(0);
      expect(loading()).not.toBeNull();
      const initial = cover();
      if (fades) expect(initial?.style.opacity).toBe('1');
      act(() => image.onLoad({ cacheType, source: { width: 280, height: 180 } }));
      expect(loading()).not.toBeNull();
      act(() => image.onDisplay());
      expect(loading()).toBeNull();
      if (fades) {
        expect(cover()).toBe(initial);
        expect(host.querySelector('img')!.nextElementSibling).toBe(initial);
        expect(initial?.style.opacity).toBe('0');
        expect(initial?.style.transitionProperty).toBe('opacity');
        expect(initial?.dataset.transitionDuration).toBe(String(motionDuration.fast));
      } else {
        expect(cover()).toBeNull();
      }
    } finally {
      motion.reduced = true;
      Platform.OS = previous;
    }
  });

  it.each(['displayed', 'error'] as const)('resets the real loading image after %s and ignores late events from the previous image', async (previousState) => {
    host = document.createElement('div');
    root = createRoot(host);
    const firstUri = 'https://example.invalid/first.png';
    const nextUri = 'https://example.invalid/next.png';
    const onLoad = vi.fn();
    const renderImage = (uri: string) => act(() => root!.render(createElement(MessageLoadingImage, {
      source: { uri }, recyclingKey: uri, onLoad, style: { width: 280, height: 180 },
    })));
    const loading = () => host!.querySelector('[data-testid="message.mediaThumbLoading"]');

    renderImage(firstUri);
    const firstEvents = imageEvents.get(firstUri)!;
    act(() => previousState === 'displayed' ? firstEvents.onDisplay() : firstEvents.onError());
    expect(loading()).toBeNull();

    renderImage(nextUri);
    expect(loading()).not.toBeNull();
    expect(host.querySelector('img')?.getAttribute('src')).toBe(nextUri);
    act(() => { firstEvents.onDisplay(); firstEvents.onError(); });
    expect(loading()).not.toBeNull();
    expect(host.querySelector('img')?.getAttribute('src')).toBe(nextUri);

    const nextEvents = imageEvents.get(nextUri)!;
    const event = { source: { width: 100, height: 50 } };
    act(() => nextEvents.onLoad(event));
    expect(onLoad).toHaveBeenCalledWith(event);
    expect(loading()).not.toBeNull();
    act(() => nextEvents.onDisplay());
    expect(loading()).toBeNull();
  });

  it('renders the real image preview without a list provider and opens its gallery', async () => {
    const container = await renderAttachment('new-message');
    expect(container.querySelector('img')?.getAttribute('src')).toBe(thumbnailUrl);
    expect(container.querySelector('[data-testid="message.mediaThumbLoading"]')).not.toBeNull();
    act(() => imageEvents.get(thumbnailUrl)!.onLoad({ source: { width: 280, height: 180 } }));
    expect(container.querySelector('[data-testid="message.mediaThumbLoading"]')).not.toBeNull();
    expect(imageEvents.get(thumbnailUrl)!.transition).toBe(0);
    act(() => imageEvents.get(thumbnailUrl)!.onDisplay());
    expect(container.querySelector('[data-testid="message.mediaThumbLoading"]')).toBeNull();
    expect(resolveMedia).toHaveBeenCalledWith(
      expect.objectContaining({ url: imageUrl, thumbnail: true }), expect.anything(),
    );
    await act(async () => (container.querySelector('[data-testid="message.mediaPreviewButton"]') as HTMLElement).click());
    expect(container.querySelector('[data-testid="lightbox"]')?.getAttribute('data-url')).toBe(imageUrl);
  });

  it('keeps local thumbnail sizing state outside the list, including the nested image component', async () => {
    const uri = 'file:///group-local-thumbnail.png';
    const layout = buildMessageContentLayout({ screenWidth: 402 });
    host = document.createElement('div');
    root = createRoot(host);
    await act(async () => root!.render(createElement(AttachmentStrip, {
      attachments: [{ kind: 'image', name: 'local.png', uri: imageUrl, previewable: false }],
      messageKey: 'local-message', clientId: 'local-message', align: 'right', layout,
      usePreviewState: useState, onResolveRemoteMedia: resolveMedia,
      getImagePreview: () => ({ attachmentId: 'local', name: 'local.png', sourceRef: imageUrl, uri }),
    })));
    expect(host.querySelector('img')?.getAttribute('src')).toBe(uri);
    act(() => imageEvents.get(uri)!.onLoad({ source: { width: 100, height: 50 } }));
    expect(host.querySelector('img')?.parentElement?.style.width).toBe('100px');
    expect(host.querySelector('img')?.parentElement?.style.height).toBe('50px');
    await act(async () => imageEvents.get(uri)!.onError());
    expect(host.querySelector('img')?.getAttribute('src')).toBe(thumbnailUrl);
  });

  it('retries a failed remote thumbnail once, then shows the fallback and keeps the gallery action', async () => {
    const container = await renderAttachment('failed-thumbnail-message');
    await act(async () => imageEvents.get(thumbnailUrl)!.onError());
    expect(resolveMedia).toHaveBeenCalledTimes(2);
    expect(resolveMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: imageUrl, thumbnail: true }),
      expect.objectContaining({ forceRefresh: true }),
    );
    await act(async () => imageEvents.get(thumbnailUrl)!.onError());
    expect(resolveMedia).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[data-testid="message.mediaThumbFallback"]')).not.toBeNull();
    await act(async () => (container.querySelector('[data-testid="message.mediaPreviewButton"]') as HTMLElement).click());
    expect(container.querySelector('[data-testid="lightbox"]')?.getAttribute('data-url')).toBe(imageUrl);
  });

  it('can reopen a group whose loaded history already contains an image', async () => {
    await renderAttachment('historical-message');
    act(() => root!.unmount());
    root = undefined;
    host!.remove();
    const reopened = await renderAttachment('historical-message');
    expect(reopened.querySelector('img')?.getAttribute('src')).toBe(thumbnailUrl);
  });
});

describe('direct-server group image previews', () => {
  const photo = { id: 'photo', name: 'photo.jpg', category: 'image' as const, mimeType: 'image/jpeg', size: 4_000_000, url: null, path: null };
  const original = { ...photo, url: 'https://example.invalid/signed/original' };
  const thumbnail = { ...photo, mimeType: 'image/webp', url: 'https://example.invalid/signed/thumbnail', thumbnail: true as const };
  const renderServer = async (resolveServerMedia: any, roomId: string, historyRevision?: string) => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'direct-photo', roomId, historyRevision, align: 'left', onResolveRemoteMedia: resolveMedia, resolveServerMedia, attachments: [photo],
    })));
    return host;
  };

  it('replaces a thumbnail that fails to render with the original instead of leaving a broken preview', async () => {
    const resolveServerMedia = vi.fn(async (_id: string, _signal?: AbortSignal, options?: { thumbnail?: boolean }) => options?.thumbnail ? thumbnail : original);
    const view = await renderServer(resolveServerMedia, 'room-thumbnail-fallback');
    expect(resolveServerMedia).toHaveBeenCalledExactlyOnceWith('photo', expect.any(AbortSignal), { thumbnail: true });
    expect(view.querySelector('img')?.getAttribute('src')).toBe(thumbnail.url);
    await act(async () => imageEvents.get(thumbnail.url)!.onError());
    expect(resolveServerMedia).toHaveBeenLastCalledWith('photo', expect.any(AbortSignal), undefined);
    expect(view.querySelector('img')?.getAttribute('src')).toBe(original.url);
  });

  it('uses the image from the prior launch, but never from a previous history revision', async () => {
    auth.user = { id: 'group-test-user' };
    setMobileAuthOwner(auth.user.id);
    try {
      const resolveServerMedia = vi.fn(async (_id: string, _signal?: AbortSignal, options?: { thumbnail?: boolean }) => options?.thumbnail ? thumbnail : original);
      const initial = await renderServer(resolveServerMedia, 'room-relaunch', 'history-before-leave');
      const diskKey = initial.querySelector('img')!.getAttribute('data-cache-key')!;
      expect(diskKey).toBeTruthy();
      cachedImagePaths.set(diskKey, '/cache/expo-image/photo.webp');
      act(() => root!.unmount());
      host!.remove();
      mediaCacheTesting.reset();
      auth.accountGeneration = 0;
      resolveServerMedia.mockClear();

      const view = await renderServer(resolveServerMedia, 'room-relaunch', 'history-before-leave');
      await vi.waitFor(async () => {
        await act(async () => undefined);
        expect(view.querySelector('img')?.getAttribute('src')).toBe('file:///cache/expo-image/photo.webp');
      });
      expect(view.querySelector('img')?.getAttribute('data-cache-key')).toBe(diskKey);
      expect(resolveServerMedia).not.toHaveBeenCalled();
      await act(async () => view.querySelector<HTMLElement>('[data-testid="message.mediaPreviewButton"]')!.click());
      expect(resolveServerMedia).toHaveBeenCalledExactlyOnceWith('photo', expect.any(AbortSignal));
      expect(view.querySelector('[data-testid="lightbox"]')?.getAttribute('data-url')).toBe(original.url);

      act(() => root!.unmount());
      host!.remove();
      cachedImagePaths.delete(diskKey);
      await renderServer(resolveServerMedia, 'room-relaunch', 'history-before-leave');
      cachedImagePaths.set(diskKey, '/cache/expo-image/photo.webp');
      act(() => root!.unmount());
      host!.remove();
      resolveServerMedia.mockClear();
      const rejoined = await renderServer(resolveServerMedia, 'room-relaunch', 'history-after-rejoin');
      expect(rejoined.querySelector('img')?.getAttribute('src')).toBe(thumbnail.url);
      expect(resolveServerMedia).toHaveBeenCalledExactlyOnceWith('photo', expect.any(AbortSignal), { thumbnail: true });
    } finally {
      auth.accountGeneration = 1;
      auth.user = undefined;
      act(() => setMobileAuthOwner(null));
    }
  });

  it('tries the original when a stale local thumbnail and its remote replacement both fail', async () => {
    auth.user = { id: 'group-test-user' };
    setMobileAuthOwner(auth.user.id);
    try {
      const diskUri = 'file:///cache/expo-image/stale.webp';
      const resolveServerMedia = vi.fn(async (_id: string, _signal?: AbortSignal, options?: { thumbnail?: boolean }) => options?.thumbnail ? thumbnail : original);
      const initial = await renderServer(resolveServerMedia, 'room-stale-local', 'history-with-image');
      const diskKey = initial.querySelector('img')!.getAttribute('data-cache-key')!;
      expect(diskKey).toBeTruthy();
      cachedImagePaths.set(diskKey, diskUri);
      act(() => root!.unmount());
      host!.remove();
      mediaCacheTesting.reset();
      resolveServerMedia.mockClear();

      const view = await renderServer(resolveServerMedia, 'room-stale-local', 'history-with-image');
      await vi.waitFor(async () => {
        await act(async () => undefined);
        expect(view.querySelector('img')?.getAttribute('src')).toBe(diskUri);
      });
      await act(async () => imageEvents.get(diskUri)!.onError());
      expect(view.querySelector('img')?.getAttribute('src')).toBe(thumbnail.url);
      await act(async () => imageEvents.get(thumbnail.url)!.onError());
      expect(view.querySelector('img')?.getAttribute('src')).toBe(original.url);
      expect(resolveServerMedia.mock.calls.map(([, , options]) => options)).toEqual([{ thumbnail: true }, undefined]);
      await act(async () => imageEvents.get(original.url)!.onError());
      expect(resolveServerMedia).toHaveBeenCalledTimes(2);
      expect(view.querySelector('[data-testid="message.mediaThumbFallback"]')).not.toBeNull();
    } finally {
      auth.user = undefined;
      act(() => setMobileAuthOwner(null));
    }
  });

  it('keeps the local preview of a queued group image instead of turning it into an unreadable file', async () => {
    const localUri = 'file:///outbox/slot-0-queued.jpg';
    const queued = { id: 'pending:client-1:0', name: 'queued.jpg', category: 'image' as const, mimeType: 'image/jpeg', size: 1_200, url: localUri, path: localUri };
    const resolveServerMedia = vi.fn(async (id: string) => { throw new Error(`INVALID_CHAT_ID:${id}`); });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'local:client-1', roomId: 'room-pending', align: 'right',
      onResolveRemoteMedia: resolveMedia, resolveServerMedia, attachments: [queued],
    })));
    expect(resolveServerMedia).not.toHaveBeenCalled();
    expect(host.querySelector('img')?.getAttribute('src')).toBe(localUri);
    await act(async () => host!.querySelector<HTMLElement>('[data-testid="message.mediaPreviewButton"]')!.click());
    expect(host.querySelector('[data-testid="lightbox"]')?.getAttribute('data-url')).toBe(localUri);
    expect(resolveServerMedia).not.toHaveBeenCalled();
  });

  it.each([
    ['a queued group file', { id: 'pending:client-1:1', name: 'queued.pdf', category: 'file' as const, mimeType: 'application/pdf', size: 1_200, url: null, path: null }],
    ['a queued group image without a local preview', { id: 'pending:client-1:2', name: 'queued.jpg', category: 'image' as const, mimeType: 'image/jpeg', size: 1_200, url: null, path: null }],
  ])('does not resolve %s through server media', async (_label, queued) => {
    const resolveServerMedia = vi.fn(async (id: string) => { throw new Error(`INVALID_CHAT_ID:${id}`); });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'local:client-1', roomId: 'room-pending', align: 'right',
      onResolveRemoteMedia: resolveMedia, resolveServerMedia, attachments: [queued],
    })));
    expect(resolveServerMedia).not.toHaveBeenCalled();
    const chip = host.querySelector<HTMLElement>('[data-testid^="message.filePreviewButton"]');
    expect(chip).not.toBeNull();
    await act(async () => chip!.click());
    expect(resolveServerMedia).not.toHaveBeenCalled();
  });
});

describe('rich answer bodies outside LegendList', () => {
  it('renders Markdown and lit file paths around a cindy-ui block without a list provider', async () => {
    host = document.createElement('div');
    root = createRoot(host);
    const statPath = vi.fn(async () => ({ kind: 'file' as const }));
    const content = 'See `src/app.ts` first.\n\n```cindy-ui\n'
      + '{"version":1,"seq":1,"op":"create","id":"intro","kind":"markdown","props":{"text":"Rich **intro**"}}\n```';
    await act(async () => root!.render(createElement(ChatFilePathContext.Provider, {
      value: { deviceId: 'device', workdir: '/work', statPath } as any,
    }, createElement(MarkdownBody, {
      renderRichAnswers: true, text: content, layout: buildMessageContentLayout({ screenWidth: 402 }),
    }))));
    expect(host.textContent).toContain('Rich intro');
    expect(host.textContent).toContain('src/app.ts');
    expect(statPath).toHaveBeenCalledWith('/work/src/app.ts');
  });
});

describe('group attachments the computer has not fetched yet', () => {
  const ready = (id: string, name: string) => ({ id, name, category: 'file' as const, mimeType: 'text/plain', size: 1, url: null, path: null });
  const pending = (id: string, name: string, state: 'loading' | 'unavailable') => ({ ...ready(id, name), mimeType: '', size: 0, state });

  const picture = (id: string, name: string) => ({ id, name, category: 'image' as const, mimeType: 'image/png', size: 1, url: `xdt-image://cache/${id}.png`, path: null });
  const summary = (runs: ReturnType<typeof botGroupAttachmentRuns>) =>
    runs.map((run) => run.kind === 'pending' ? `${run.attachment.id}:${run.attachment.state}` : run.attachments.map((item) => item.id).join('+'));

  it.each(['device', 'server'] as const)('opens the tapped group image by ID when preview URLs match (%s)', async (source) => {
    host = document.createElement('div');
    root = createRoot(host);
    const shared = 'https://example.invalid/shared-preview.png';
    const attachments = ['first', 'second'].map(id => ({ ...picture(id, 'same.png'), url: shared }));
    const resolveServerMedia = vi.fn(async (id: string, _signal?: AbortSignal, options?: { thumbnail?: boolean }) => ({
      ...attachments.find(item => item.id === id)!, url: options?.thumbnail ? shared : `https://example.invalid/full/${id}`,
    }));
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'same-preview', align: 'left', attachments, onResolveRemoteMedia: resolveMedia,
      ...(source === 'server' ? { resolveServerMedia } : {}),
    })));
    const buttons = host.querySelectorAll<HTMLElement>('[data-testid="message.mediaPreviewButton"]');
    expect(buttons.length).toBe(2);
    if (source === 'server') resolveServerMedia.mockClear();
    await act(async () => buttons[1]!.click());
    expect(host.querySelector('[data-testid="lightbox"]')?.getAttribute('data-image-key')).toBe('second');
    if (source === 'server') {
      expect(resolveServerMedia).toHaveBeenCalledTimes(1);
      expect(resolveServerMedia).toHaveBeenCalledWith('second', expect.any(AbortSignal));
    }
  });

  it.each(['left', 'right'] as const)('groups direct-server files while opening each same-named attachment by ID (%s)', async (align) => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const resolveServerMedia = vi.fn(async (id: string) => ({ ...ready(id, 'same.txt'),
      category: id === 'photo' ? 'image' as const : 'file' as const,
      url: `https://example.invalid/signed/${id}`, mimeType: id === 'photo' ? 'image/png' : 'text/plain' }));
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'direct', align, onResolveRemoteMedia: resolveMedia, resolveServerMedia,
      attachments: [ready('first', 'same.txt'), ready('second', 'same.txt'),
        pending('gone', 'gone.md', 'unavailable'), ready('photo', 'photo.png')],
    })));
    const chips = [...host.querySelectorAll<HTMLElement>('[data-testid^="message.filePreviewButton"]')];
    expect(chips).toHaveLength(3);
    expect(chips[0]!.parentElement).toBe(chips[1]!.parentElement);
    expect(chips[1]!.parentElement).not.toBe(chips[2]!.parentElement);
    expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['first', 'second', 'photo']);
    expect(host.querySelector('img')?.getAttribute('src')).toBe('https://example.invalid/signed/photo');
    resolveServerMedia.mockClear();
    expect(resolveMedia).not.toHaveBeenCalled();
    await act(async () => chips[1]!.click());
    await act(async () => chips[0]!.click());
    expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['second', 'first']);
    expect(host.querySelector('[data-testid="groupChat.server.textAttachmentPreview"]')?.getAttribute('data-url')).toBe('https://example.invalid/signed/first');
    expect(openBrowserAsync).not.toHaveBeenCalled();
    await act(async () => host!.querySelector<HTMLElement>('[data-testid="message.mediaPreviewButton"]')!.click());
    expect(resolveServerMedia).toHaveBeenLastCalledWith('photo', expect.any(AbortSignal));
    expect(host.querySelector('[data-testid="lightbox"]')?.getAttribute('data-url')).toBe('https://example.invalid/signed/photo');
    expect(openBrowserAsync).not.toHaveBeenCalled();
  });

  it('exports an unpreviewable group file once by its current media ID after access and download retries', async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const message: ChatMessage = {
      id: 'reply', seq: '1', authorId: 'bot', author: { kind: 'bot', name: 'Writer' },
      createdAt: '2026-12-16T00:00:00Z', deleted: false, threadRootId: null,
      content: [{ type: 'text', text: '[Report](sample.xlsx) [Other](../other.xlsx)' }],
    };
    expect(chatMessageAttachments(message)).toEqual([]);
    message.content.push({ type: 'media', mediaId: 'report', caption: 'sample.xlsx' });
    const attachments = chatMessageAttachments(message);
    const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const media = { ...attachments[0]!, mimeType, url: 'https://example.invalid/renewed' };
    const resolveServerMedia = vi.fn(async (_id: string) => media);
    const download = vi.mocked(downloadRemoteMediaShareTemp).mockReset();
    vi.mocked(shareAsync).mockReset();
    vi.mocked(Alert.alert).mockImplementation((_title, _message, _buttons, options) => options?.onDismiss?.());
    const render = () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: message.id, roomId: 'room', align: 'left', onResolveRemoteMedia: resolveMedia, resolveServerMedia, attachments,
    }));
    await act(async () => render());
    await act(async () => render());
    const chips = host.querySelectorAll<HTMLElement>('[data-testid^="message.filePreviewButton"]');
    expect(chips).toHaveLength(1);
    resolveServerMedia.mockResolvedValueOnce({ ...media, url: 'https://example.invalid/expired' });
    await act(async () => chips[0]!.click());
    const action = host.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewShare"]');
    expect(action).toBeTruthy();
    resolveServerMedia.mockRejectedValueOnce(new Error('FORBIDDEN'))
      .mockResolvedValueOnce({ ...media, url: 'file:///other.xlsx' })
      .mockResolvedValueOnce({ ...media, id: 'other' });
    await act(async () => action!.click());
    await act(async () => action!.click());
    await act(async () => action!.click());
    expect(download).not.toHaveBeenCalled();
    download.mockResolvedValueOnce(null).mockResolvedValueOnce('file:///synthetic/sample.xlsx');
    await act(async () => action!.click());
    expect(shareAsync).not.toHaveBeenCalled();
    await act(async () => { action!.click(); action!.click(); });
    expect(download).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenLastCalledWith(media.url, mimeType, 'sample.xlsx', expect.any(AbortSignal));
    expect(resolveServerMedia.mock.calls.every(([id]) => id === 'report')).toBe(true);
    expect(shareAsync).toHaveBeenCalledExactlyOnceWith('file:///synthetic/sample.xlsx', { mimeType });
    expect(Alert.alert).toHaveBeenCalledTimes(4);
    download.mockResolvedValueOnce('file:///synthetic/second.xlsx');
    vi.mocked(shareAsync).mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => action!.click());
    expect(Alert.alert).toHaveBeenCalledTimes(5);
    expect(vi.mocked(Alert.alert).mock.calls[4]?.[0]).not.toBe(vi.mocked(Alert.alert).mock.calls[3]?.[0]);
    expect(resolveMedia).not.toHaveBeenCalled();
  });

  it('opens HTML, Markdown and JSON server files in the in-app preview instead of the browser', async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const names: Record<string, string> = { html: 'report.html', markdown: 'notes.md', json: 'summary.json' };
    const resolveServerMedia = vi.fn(async (id: string) => ({
      ...ready(id, names[id]!),
      url: 'https://example.invalid/signed/' + id,
    }));
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'text-files', align: 'left', onResolveRemoteMedia: resolveMedia, resolveServerMedia,
      attachments: Object.entries(names).map(([id, name]) => ready(id, name)),
    })));

    for (const [index, [id, name, kind]] of [
      ['html', names.html, 'html'],
      ['markdown', names.markdown, 'markdown'],
      ['json', names.json, 'json'],
    ].entries()) {
      const chip = host.querySelectorAll<HTMLElement>('[data-testid^="message.filePreviewButton"]')[index]!;
      await act(async () => chip.click());
      const preview = host.querySelector('[data-testid="groupChat.server.textAttachmentPreview"]');
      expect(preview?.textContent).toBe(name);
      expect(preview?.getAttribute('data-url')).toBe('https://example.invalid/signed/' + id);
      expect(resolveServerMedia).toHaveBeenLastCalledWith(id, expect.any(AbortSignal));
      expect(preview?.getAttribute('data-kind')).toBe(kind);
    }
    expect(openBrowserAsync).not.toHaveBeenCalled();
  });

  it('opens a saved group file only after the server allows it', async () => {
    auth.user = { id: 'group-test-user' };
    setMobileAuthOwner(auth.user.id);
    try {
      host = document.createElement('div');
      document.body.append(host);
      root = createRoot(host);
      savedGroupFile.mockResolvedValue({ url: 'file:///saved/notes.md', mimeType: 'text/markdown', size: 10 });
      const resolveServerMedia = vi.fn(async (id: string) => ({ ...ready(id, 'notes.md'), url: 'https://example.invalid/signed/' + id }));
      await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
        messageId: 'saved', roomId: 'room-saved', historyRevision: 'joined', align: 'left',
        onResolveRemoteMedia: resolveMedia, resolveServerMedia, attachments: [ready('notes', 'notes.md')],
      })));
      const open = () => act(async () => host!.querySelector<HTMLElement>('[data-testid^="message.filePreviewButton"]')!.click());
      const shown = () => host!.querySelector('[data-testid="groupChat.server.textAttachmentPreview"]')?.getAttribute('data-url');
      await open();
      await vi.waitFor(async () => { await act(async () => undefined); expect(shown()).toBe('file:///saved/notes.md'); });
      expect(resolveServerMedia).toHaveBeenLastCalledWith('notes', expect.any(AbortSignal));
    } finally {
      savedGroupFile.mockReset().mockResolvedValue(null);
      auth.user = undefined;
      act(() => setMobileAuthOwner(null));
    }
  });

  it('keeps the sent order: neighbours of one kind share a strip, each pending one stands alone', () => {
    const runs = botGroupAttachmentRuns([ready('a', 'a.txt'), pending('b', 'b.png', 'loading'), ready('c', 'c.txt'), ready('d', 'd.txt'), pending('e', 'e.md', 'unavailable')]);
    expect(summary(runs)).toEqual(['a', 'b:loading', 'c+d', 'e:unavailable']);
  });

  it('never hands a strip both a picture and a file, since a strip draws pictures first', () => {
    expect(summary(botGroupAttachmentRuns([ready('r', 'report.pdf'), picture('p', 'photo.png')]))).toEqual(['r', 'p']);
    expect(summary(botGroupAttachmentRuns([picture('p', 'a.png'), picture('q', 'b.png'), ready('r', 'r.pdf'), ready('s', 's.md'), picture('t', 't.png')])))
      .toEqual(['p+q', 'r+s', 't']);
  });

  it('shows the loading / unavailable state instead of an openable file', async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'm', align: 'left', onResolveRemoteMedia: resolveMedia,
      attachments: [pending('late', 'late.png', 'loading'), pending('gone', 'gone.md', 'unavailable')],
    })));
    expect(host.querySelector('[aria-label="late.png, Loading…"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="gone.md, Unavailable right now"]')).not.toBeNull();
    expect(host.textContent).toContain('Loading…');
    expect(host.textContent).toContain('Unavailable right now');
    expect(resolveMedia).not.toHaveBeenCalled();
  });

  it.each([
    ['device file without URL or path', 'ios', ready('local', 'local.txt'), 'button'],
    ['loading attachment', 'android', pending('late', 'late.png', 'loading'), 'dismiss'],
    ['unavailable attachment', 'android', pending('gone', 'gone.md', 'unavailable'), 'button'],
  ] as const)('covers the timeline from the native %s alert until dismissal', async (_, os, attachment, close) => {
    const originalOS = Platform.OS;
    Platform.OS = os;
    host = document.createElement('div');
    root = createRoot(host);
    vi.mocked(Alert.alert).mockImplementationOnce(() => expect(hasActiveNativeModal()).toBe(true));
    try {
      await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
        messageId: 'm', align: 'left', onResolveRemoteMedia: resolveMedia,
        attachments: [attachment],
      })));
      const chip = host.querySelector<HTMLElement>('[data-testid^="message.filePreviewButton"]')!;
      expect(chip).not.toBeNull();

      act(() => chip.click());
      const [title, , buttons, options] = vi.mocked(Alert.alert).mock.calls[0]!;
      expect(title).toBe(attachment.name);
      expect(hasActiveNativeModal()).toBe(true);

      if (close === 'button') buttons?.[0]?.onPress?.();
      else options?.onDismiss?.();
      expect(hasActiveNativeModal()).toBe(false);
    } finally {
      Platform.OS = originalOS;
    }
  });

  it('a late dismissal of one informational alert cannot uncover another', () => {
    presentNativeInformationalAlert('first');
    presentNativeInformationalAlert('second');
    const [, , firstButtons, firstOptions] = vi.mocked(Alert.alert).mock.calls[0]!;
    const [, , secondButtons] = vi.mocked(Alert.alert).mock.calls[1]!;
    expect(getActiveNativeModalCount()).toBe(2);
    firstButtons?.[0]?.onPress?.();
    firstOptions?.onDismiss?.();
    expect(getActiveNativeModalCount()).toBe(1);
    secondButtons?.[0]?.onPress?.();
    expect(hasActiveNativeModal()).toBe(false);
  });
});

vi.mock('expo-file-system', () => ({ File: class {} }));
vi.mock('expo-sharing', () => ({ shareAsync: vi.fn() }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => null }));
vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => null }));

it('renders nested reply levels inside one selectable text run', async () => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(MarkdownBody, {
    layout: buildMessageContentLayout({ screenWidth: 390 }), selectable: true,
    text: '- A\n  - B\n    - C\n  - D\n- E',
  })));
  expect(host.textContent).toBe('• A\n\n\u2003◦ B\n\n\u2003\u2003▪ C\n\n\u2003◦ D\n\n• E');
  expect(host.querySelectorAll('[data-testid="message.markdownTextRun"]')).toHaveLength(1);
});

it('gives standalone list markers a minimum width instead of a fixed one', async () => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(MarkdownBody, {
    layout: buildMessageContentLayout({ screenWidth: 360 }), selectable: false,
    text: '100. ![shot](https://example.com/shot.png)\n\n- [x] ![done](https://example.com/done.png)',
  })));
  const markerStyle = (text: string) => [...host!.querySelectorAll<HTMLElement>('div')]
    .find(element => element.childElementCount === 0 && element.textContent === text)!.style;
  expect(markerStyle('100.').minWidth).toBe('20px');
  expect(markerStyle('100.').width).toBe('');
  expect(markerStyle('100.').flexShrink).toBe('0');
  expect(markerStyle('✓').width).toBe('16px');
  expect(markerStyle('✓').minWidth).toBe('');
});

it('keeps an Android paragraph, multiline quote and list in one selectable text root', async () => {
  const originalOS = Platform.OS;
  Platform.OS = 'android';
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  try {
    const body = (selectable: boolean) => createElement(MarkdownBody, {
      layout: buildMessageContentLayout({ screenWidth: 390 }), selectable,
      text: '前段\n换行\n\n> 引用\n> **第二行**\n\n- 尾项',
    });
    await act(async () => root!.render(body(false)));
    expect(host.querySelector('[data-testid="message.markdownQuote"]')).not.toBeNull();
    await act(async () => root!.render(body(true)));
    const runs = host.querySelectorAll('[data-testid="message.markdownTextRun"]');
    expect(runs).toHaveLength(1);
    expect(runs[0]!.textContent).toBe('前段\n换行\n\n> 引用\n第二行\n\n• 尾项');
  } finally {
    Platform.OS = originalOS;
  }
});

it('quotes across nested items after streaming completes without another native layout', async () => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const commitQuote = vi.fn();
  const askInSideChat = vi.fn();
  const renderBody = (selectable: boolean) => createElement(SelectionQuoteContext.Provider, {
    value: { commitQuote, askInSideChat },
  }, createElement(MarkdownBody, {
    layout: buildMessageContentLayout({ screenWidth: 390 }), selectable, streaming: !selectable,
    text: '- parent\n  - child 😀',
  }));
  await act(async () => root!.render(renderBody(false)));
  const streamingRoot = host.querySelector('[data-uitextview="root"]');
  const native = nativeTextRoots.get('message.markdownTextRun')!;
  expect(native.selectable).toBe(false);
  expect(native.onMenuAction).toBeUndefined();
  const text = host.textContent!;
  native.onTextLayout?.({ nativeEvent: { lines: [text] } });
  await act(async () => root!.render(renderBody(true)));
  expect(host.querySelector('[data-uitextview="root"]')).toBe(streamingRoot);
  const settled = nativeTextRoots.get('message.markdownTextRun')!;
  expect(settled.selectable).toBe(true);
  const event = { nativeEvent: { target: 1, start: text.indexOf('parent'), end: text.length } };
  settled.onMenuAction!(event);
  settled.onSideChatMenuAction!(event);
  expect(commitQuote).toHaveBeenCalledExactlyOnceWith('parent\n\n\u2003◦ child 😀');
  expect(askInSideChat).toHaveBeenCalledExactlyOnceWith('parent\n\n\u2003◦ child 😀');
});

it('retains nesting when an inline image puts a reply item on the single-block path', async () => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(MarkdownBody, {
    layout: buildMessageContentLayout({ screenWidth: 390 }), selectable: true,
    text: '- A\n  - B ![pic](https://example.invalid/nested.png)',
  })));
  const marker = [...host.querySelectorAll('div')].find(e => e.textContent === '◦');
  expect(marker).toBeDefined();
  expect(marker!.parentElement!.style.paddingLeft).toBe('17px');
  expect(marker!.parentElement!.textContent).toContain('B');
});

it.each([true, false])('keeps paragraph indentation on long nested text and its bounded continuation (selectable=%s)', async (selectable) => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const child = 'child 😀 **bold** '.repeat(200);
  await act(async () => root!.render(createElement(MarkdownBody, {
    layout: buildMessageContentLayout({ screenWidth: 390 }), selectable,
    allowIosUITextView: false, text: '- A\n  - ' + child + '\n  - sibling',
  })));
  const paragraphs = [...host.querySelectorAll<HTMLElement>('[data-paragraph-indent="17"]')];
  expect(paragraphs.length).toBeGreaterThan(2);
  expect(paragraphs[0]!.getAttribute('data-first-line-indent')).toBe('0');
  expect(paragraphs.some(p => p.getAttribute('data-first-line-indent') === '17')).toBe(true);
  expect(host.textContent?.match(/◦/g)).toHaveLength(2);
  expect(paragraphs.at(-1)!.textContent).toBe('\u2003◦ sibling');
});

it.each([
  { selectable: false, allowIosUITextView: true },
  { selectable: true, allowIosUITextView: false },
  { selectable: true, allowIosUITextView: true, boundTextRuns: true },
])('keeps fallback blocks out of the UIKit span family (%j)', async (options) => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(MarkdownBody, {
    layout: buildMessageContentLayout({ screenWidth: 390 }), ...options,
    text: '- A\n  - B\n\n> **quote**\n\n```js\nconst answer = 1;\n```',
  })));
  expect(host.textContent).toContain('quote');
  expect(host.textContent).toContain('const answer = 1;');
  expect(host.querySelector('[data-testid="message.markdownQuote"] [data-uitextview]')).toBeNull();
  const orphanedSpans = [...host.querySelectorAll('[data-uitextview="span"]')]
    .filter(span => !span.closest('[data-uitextview="root"]'));
  expect(orphanedSpans).toHaveLength(0);
});

it('lets earlier renders of a message go while the page around it keeps changing', async () => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const pages: WeakRef<object>[] = [];
  const layouts: WeakRef<object>[] = [];
  const props = { layout: buildMessageContentLayout({ screenWidth: 390 }), selectable: true, markdownImageCacheKey: '',
    text: 'Look: ![shot](https://example.com/shot.png)\n\n```js\nconst answer = 1;\n```' } as Parameters<typeof MarkdownBody>[0];
  const refreshOneInput = [
    (turn: number) => { props.markdownImageCacheKey = `files-${turn}`; },
    (turn: number) => {
      const page = { turn };
      pages.push(new WeakRef(page));
      props.onOpenPayload = () => { page.turn = -1; };
    },
    () => { props.layout = { ...props.layout }; layouts.push(new WeakRef(props.layout)); },
  ];
  for (let turn = 0; turn < 36; turn += 1) {
    refreshOneInput[turn % refreshOneInput.length]!(turn);
    await act(async () => root!.render(createElement(MarkdownBody, { ...props })));
  }
  await collectGarbage();
  expect(countAlive(pages)).toBeLessThanOrEqual(4);
  expect(countAlive(layouts)).toBeLessThanOrEqual(4);
});

describe('rich answer tables inside a swipeable group message', () => {
  const GROUP_ROW_INSET = 70;
  const TABLE_BORDERS = 2;
  const shortTable = '| A | B |\n| --- | --- |\n| 1 | 2 |';
  const wideTable = `| ${'long heading '.repeat(3)} | ${'long heading '.repeat(3)} |\n| --- | --- |\n| 1 | 2 |`;
  const ClaimProbe = ({ claims, children }: any) => createElement('div', { 'data-claims': String(claims) }, children);
  const claims = () => host!.querySelector('[data-claims]')!.getAttribute('data-claims');
  const tableWidth = () => {
    const header = host!.querySelector('[data-testid="message.markdownTable"]')!.firstElementChild!.firstElementChild!;
    return [...header.children].reduce((total, cell) => {
      const sized = [cell, ...cell.querySelectorAll('*')].find((element) => (element as HTMLElement).style?.width) as HTMLElement;
      return total + parseFloat(sized.style.width);
    }, 0);
  };
  const renderTable = async (screenWidth: number, table: string, swipeable = true) => {
    if (!root) { host = document.createElement('div'); root = createRoot(host); }
    const content = '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'table', kind: 'markdown', props: { text: table } }) + '\n```';
    await act(async () => root!.render(createElement(HorizontalSwipeClaimContext.Provider, { value: swipeable ? ClaimProbe : null },
      createElement(MarkdownBody, { renderRichAnswers: true, text: content, layout: buildMessageContentLayout({ screenWidth }), selectable: false }))));
  };
  const settle = async (available: number, hugsContent = false) => {
    const widths: number[] = [];
    for (let pass = 0; pass < 6; pass++) {
      const content = tableWidth() + TABLE_BORDERS;
      const viewport = hugsContent ? Math.min(available, content) : available;
      await act(async () => {
        horizontalScroll.current.onLayout?.({ nativeEvent: { layout: { width: viewport, height: 80 } } });
        horizontalScroll.current.onContentSizeChange?.(content, 80);
      });
      widths.push(tableWidth());
    }
    expect(widths.at(-1)).toBe(widths.at(-2));
    return widths.at(-1)!;
  };

  it.each([320, 360, 361, 393, 411])('leaves the left swipe to quoting when a short table fits a %idp screen', async (screenWidth) => {
    await renderTable(screenWidth, shortTable);
    const width = await settle(screenWidth - GROUP_ROW_INSET);
    expect(claims()).toBe('false');
    expect(width + TABLE_BORDERS).toBe(screenWidth - GROUP_ROW_INSET);
  });

  it('keeps a genuinely wide table at its natural width and scrollable', async () => {
    await renderTable(411, wideTable);
    const natural = tableWidth();
    expect(natural).toBeGreaterThan(411);
    expect(await settle(411 - GROUP_ROW_INSET)).toBe(natural);
    expect(claims()).toBe('true');
  });

  it('refits a short table across rotation in both directions', async () => {
    for (const screenWidth of [411, 891, 411]) {
      await renderTable(screenWidth, shortTable);
      const width = await settle(screenWidth - GROUP_ROW_INSET);
      expect(claims()).toBe('false');
      expect(width + TABLE_BORDERS).toBe(screenWidth - GROUP_ROW_INSET);
    }
  });

  it('settles instead of shrinking repeatedly when its container hugs the table', async () => {
    await renderTable(411, shortTable);
    expect(await settle(341.4, true)).toBe(339);
    expect(claims()).toBe('false');
  });

  it('keeps the estimated table width outside swipeable messages', async () => {
    await renderTable(411, shortTable, false);
    expect(tableWidth()).toBe(347);
    expect(horizontalScroll.current.onLayout).toBeUndefined();
  });
});


describe('Android group file save to phone', () => {
  const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  function groupMessage() {
    return {
      id: 'reply', seq: '1', authorId: 'bot', author: { kind: 'bot' as const, name: 'Writer' },
      createdAt: '2026-12-16T00:00:00Z', deleted: false, threadRootId: null,
      content: [{ type: 'text' as const, text: 'report' }, { type: 'media' as const, mediaId: 'report', caption: 'sample.xlsx' }],
    } as ChatMessage;
  }
  async function renderUnsupported() {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const message = groupMessage();
    const attachments = chatMessageAttachments(message);
    const media = { ...attachments[0]!, mimeType, url: 'https://example.invalid/renewed' };
    const resolveServerMedia = vi.fn(async (_id: string) => media);
    const download = vi.mocked(downloadRemoteMediaShareTemp).mockReset();
    vi.mocked(shareAsync).mockReset();
    const render = () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: message.id, roomId: 'room', align: 'left', onResolveRemoteMedia: resolveMedia, resolveServerMedia, attachments,
    }));
    await act(async () => render());
    await act(async () => render());
    await act(async () => host!.querySelector<HTMLElement>('[data-testid^="message.filePreviewButton"]')!.click());
    return { media, download };
  }

  it('saves the unsupported group attachment original through Save As and keeps export sharing', async () => {
    platformState.os = 'android';
    const save = vi.fn().mockResolvedValue('saved');
    platformState.saveFileAs = save;
    const { media, download } = await renderUnsupported();
    download.mockResolvedValueOnce('file:///cache/share/sample.xlsx');
    const shareButton = host!.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewShare"]');
    const saveButton = host!.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewSave"]');
    expect(shareButton).not.toBeNull();
    expect(saveButton).not.toBeNull();
    await act(async () => saveButton!.click());
    expect(download).toHaveBeenCalledExactlyOnceWith(media.url, mimeType, 'sample.xlsx', expect.any(AbortSignal));
    expect(save).toHaveBeenCalledExactlyOnceWith('file:///cache/share/sample.xlsx', 'sample.xlsx', mimeType);
    expect(vi.mocked(shareAsync)).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('treats cancelling the Save As picker as a no-op without an error', async () => {
    platformState.os = 'android';
    platformState.saveFileAs = vi.fn().mockResolvedValue('cancelled');
    const { download } = await renderUnsupported();
    download.mockResolvedValueOnce('file:///cache/share/sample.xlsx');
    await act(async () => host!.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewSave"]')!.click());
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('alerts a save failure when the Android bridge rejects the write', async () => {
    platformState.os = 'android';
    platformState.saveFileAs = vi.fn().mockRejectedValue(new Error('disk full'));
    const { download } = await renderUnsupported();
    download.mockResolvedValueOnce('file:///cache/share/sample.xlsx');
    await act(async () => host!.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewSave"]')!.click());
    expect(Alert.alert).toHaveBeenCalledOnce();
    expect(vi.mocked(Alert.alert).mock.calls[0]?.[0]).toBe(i18n.t('files.preview.saveFailed'));
  });

  it('hides the save entry without the bridge while keeping export sharing', async () => {
    platformState.os = 'android';
    const { download } = await renderUnsupported();
    expect(host!.querySelector('[data-testid="message.attachmentPreviewSave"]')).toBeNull();
    const shareButton = host!.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewShare"]')!;
    download.mockResolvedValueOnce('file:///cache/share/sample.xlsx');
    await act(async () => shareButton.click());
    expect(vi.mocked(shareAsync)).toHaveBeenCalledOnce();
  });

  it('lets the same preview share and save again after an account switch rejects a save and the account is restored', async () => {
    platformState.os = 'android';
    act(() => setMobileAuthOwner('account-before-switch'));
    const save = vi.fn().mockResolvedValue('saved');
    platformState.saveFileAs = save;
    try {
      const { media, download } = await renderUnsupported();
      const saveButton = () => host!.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewSave"]')!;
      const shareButton = () => host!.querySelector<HTMLElement>('[data-testid="message.attachmentPreviewShare"]')!;
      act(() => invalidateMobileAuthOwnerForSwitch());
      await act(async () => saveButton().click());
      expect(download).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(Alert.alert).not.toHaveBeenCalled();

      act(() => setMobileAuthOwner('account-before-switch'));
      download.mockResolvedValueOnce('file:///cache/share/sample.xlsx')
        .mockResolvedValueOnce('file:///cache/share/sample.xlsx');
      await act(async () => shareButton().click());
      expect(download).toHaveBeenCalledWith(media.url, mimeType, 'sample.xlsx', expect.any(AbortSignal));
      expect(vi.mocked(shareAsync)).toHaveBeenCalledOnce();
      await act(async () => saveButton().click());
      expect(download).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledExactlyOnceWith('file:///cache/share/sample.xlsx', 'sample.xlsx', mimeType);
    } finally {
      act(() => setMobileAuthOwner(null));
    }
  });

  it('saves a previewable group PDF from the preview header', async () => {
    platformState.os = 'android';
    vi.mocked(shareAsync).mockReset();
    const save = vi.fn().mockResolvedValue('saved');
    platformState.saveFileAs = save;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const message = {
      id: 'reply-pdf', seq: '2', authorId: 'bot', author: { kind: 'bot' as const, name: 'Writer' },
      createdAt: '2026-12-16T00:00:00Z', deleted: false, threadRootId: null,
      content: [{ type: 'text' as const, text: 'paper' }, { type: 'media' as const, mediaId: 'paper', caption: 'paper.pdf' }],
    } as ChatMessage;
    const attachments = chatMessageAttachments(message);
    const media = { ...attachments[0]!, mimeType: 'application/pdf', url: 'https://example.invalid/paper.pdf' };
    const resolveServerMedia = vi.fn(async (_id: string) => media);
    const download = vi.mocked(downloadRemoteMediaShareTemp).mockReset();
    const render = () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: message.id, roomId: 'room', align: 'left', onResolveRemoteMedia: resolveMedia, resolveServerMedia, attachments,
    }));
    await act(async () => render());
    await act(async () => render());
    await act(async () => host!.querySelector<HTMLElement>('[data-testid^="message.filePreviewButton"]')!.click());
    await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
    const saveAction = host!.querySelector<HTMLElement>('[data-testid="preview.action.save"]');
    expect(saveAction).not.toBeNull();
    download.mockResolvedValueOnce('file:///cache/share/paper.pdf');
    await act(async () => saveAction!.click());
    expect(download).toHaveBeenCalledWith(media.url, 'application/pdf', 'paper.pdf', expect.any(AbortSignal));
    expect(save).toHaveBeenCalledExactlyOnceWith('file:///cache/share/paper.pdf', 'paper.pdf', 'application/pdf');
    expect(vi.mocked(shareAsync)).not.toHaveBeenCalled();
  });

  it('passes the lightbox cancellation signal when saving a standalone image attachment', async () => {
    const { RemoteAttachmentPreview } = await import('@/session/RemoteAttachmentPreview');
    platformState.os = 'android';
    platformState.saveFileAs = vi.fn().mockResolvedValue('saved');
    const download = vi.mocked(downloadRemoteMediaShareTemp).mockReset().mockResolvedValueOnce('file:///cache/share/photo.png');
    const url = 'https://example.invalid/photo.png';
    root = createRoot(document.createElement('div'));
    await act(async () => root!.render(createElement(RemoteAttachmentPreview, {
      name: 'photo.png', resolve: async () => ({ url, mimeType: 'image/png' }), onClose: vi.fn(),
    })));
    const { signal } = new AbortController();
    await act(async () => { await platformState.lightboxOnSaveFile!({}, url, 'image/png', signal); });
    expect(download.mock.calls[0]![3]).toBe(signal);
    expect(platformState.saveFileAs).toHaveBeenCalledExactlyOnceWith('file:///cache/share/photo.png', 'photo.png', 'image/png');
  });

  it('passes a save-to-phone handler for group image lightbox originals', async () => {
    platformState.os = 'android';
    const save = vi.fn().mockResolvedValue('saved');
    platformState.saveFileAs = save;
    const resolveServerMedia = vi.fn(async (id: string) => ({
      id, name: 'photo.png', category: 'image' as const, mimeType: 'image/png', size: 120, path: null,
      url: 'https://example.invalid/photo.png',
    }));
    const download = vi.mocked(downloadRemoteMediaShareTemp).mockReset().mockResolvedValueOnce('file:///cache/share/photo.png');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'photo-row', roomId: 'room', align: 'left', onResolveRemoteMedia: resolveMedia, resolveServerMedia,
      attachments: [{ id: 'photo', name: 'photo.png', category: 'image', mimeType: 'image/png', size: 120, path: null, url: 'https://example.invalid/photo.png' }],
    })));
    await act(async () => host!.querySelector<HTMLElement>('[data-testid="message.mediaPreviewButton"]')!.click());
    await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
    expect(platformState.lightboxOnSaveFile).toBeDefined();
    const { signal } = new AbortController();
    await act(async () => {
      await platformState.lightboxOnSaveFile!({
        kind: 'image', url: 'attachment:photo', title: 'photo.png', previewable: false,
      }, 'file:///cache/photo-original.png', 'image/png', signal);
    });
    expect(download.mock.calls[0]![3]).toBe(signal);
    expect(download).toHaveBeenCalledWith('file:///cache/photo-original.png', 'image/png', 'photo.png', signal);
    expect(save).toHaveBeenCalledExactlyOnceWith('file:///cache/share/photo.png', 'photo.png', 'image/png');
  });
});
