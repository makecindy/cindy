// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import type { ResolveRemoteMediaFn } from '@/session/remoteMedia';

vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({
  top: 0, bottom: 0, left: 12, right: 12, contentTop: 48,
  documentContentTop: 64, documentHeaderHeight: 64, sharedStatusRow: false,
}) }));
vi.mock('@/session/McpAppCard', () => ({ McpAppCard: () => null }));
vi.mock('@/plugins/PluginNativeIntent', () => ({ PluginNativeIntent: () => null }));
vi.mock('@/plugins/PluginModelPicker', () => ({ PluginModelPicker: () => null }));
vi.mock('react-native-webview', () => ({ WebView: () => null }));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => null,
  requireNativeViewManager: () => () => null,
}));

const runtime = vi.hoisted(() => ({
  alerts: [] as unknown[][],
  accountGeneration: 1,
  userId: undefined as string | null | undefined,
  clearMemoryCache: vi.fn(async () => true),
  clearDiskCache: vi.fn(async () => true),
  imageEvents: new Map<string, { onLoad?: (event: unknown) => void; onError?: () => void; onDisplay?: () => void }>(),
}));
const openBrowserAsync = vi.hoisted(() => vi.fn(async (_url: string) => ({})));
vi.mock("expo-sharing", () => ({ shareAsync: vi.fn() }));
vi.mock("expo-file-system", () => ({
  File: class {
    exists = false;
  },
}));
vi.mock("@/session/SheetModal", () => ({
  SheetModal: ({ visible, children }: any) => (visible ? children : null),
}));
vi.mock('expo-web-browser', () => ({ openBrowserAsync }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  const view = ({ children, testID, accessibilityLabel, onPress }: any) => React.createElement('div', {
    'data-testid': testID, 'aria-label': accessibilityLabel,
    onClick: onPress ? (event: any) => onPress({ stopPropagation: () => event.stopPropagation() }) : undefined,
  }, children);
  class Value { constructor(public value: number) {} interpolate() { return 0; } setValue() {} stopAnimation() {} }
  return {
    View: view, Text: view, Pressable: view, ScrollView: view, Modal: view, ActivityIndicator: view,
    Image: Object.assign(view, { getSize() {} }), StatusBar: () => null,
    FlatList: ({ data, renderItem }: any) => React.createElement('div', null,
      data.map((item: unknown, index: number) => React.createElement(React.Fragment, { key: index }, renderItem({ item, index })))),
    Animated: { Value, View: view, Text: view, createAnimatedComponent: (c: any) => c,
      timing: () => ({ start() {}, stop() {} }), loop: () => ({ start() {}, stop() {} }), sequence: () => ({ start() {}, stop() {} }) },
    Platform: { OS: 'android', select: (s: any) => s.android ?? s.default },
    StyleSheet: { create: (s: any) => s, flatten: (s: any) => s, hairlineWidth: 1, absoluteFill: {}, absoluteFillObject: {} },
    Easing: { linear: (n: number) => n, bezier: () => (n: number) => n },
    AccessibilityInfo: {}, Linking: {},
    Alert: { alert: (...args: unknown[]) => runtime.alerts.push(args) },
    useWindowDimensions: () => ({ width: 393, height: 851, scale: 2.75, fontScale: 1 }),
  };
});
vi.mock('lucide-react-native', () => Object.fromEntries([
  'Mail', 'CalendarDays', 'Folder', 'ChartColumn', 'Info', 'Clock', 'MapPin', 'Coffee', 'Image', 'Users', 'Star',
  'Database', 'FileArchive', 'FileAudio', 'FileChartColumn', 'FileCode', 'FileImage', 'FileSpreadsheet', 'FileText', 'FileVideo',
  'ArrowLeftRight', 'ArrowUp', 'Bot', 'Check', 'ChevronDown', 'ChevronRight', 'ChevronUp', 'Circle', 'CircleAlert', 'CircleCheck',
  'CircleDashed', 'CircleMinus', 'CircleStop', 'CircleX', 'Copy', 'Download', 'Ellipsis', 'ExternalLink', 'File', 'Ghost', 'Layers', 'ListTodo', 'LoaderCircle',
  'MessageSquarePlus', 'Pen', 'PencilLine', 'RefreshCw', 'Send', 'Share', 'Sparkles', 'Split', 'Timer', 'Trash2', 'TriangleAlert',
  'Undo2',
      "Redo2",
      "X",
      "Minus",
      "Plus",
      "Scan",
      "Maximize",
      "ChevronLeft",
      "Search",
      "WrapText",
      "ListOrdered",
      "Code",
].map((name) => [name, () => null])));
vi.mock('react-native-svg', () => ({ default: () => null, Circle: () => null, Path: () => null }));
vi.mock('react-native-uitextview', () => ({ UITextView: () => null }));
vi.mock('expo-image', async () => {
  const { createElement } = await import('react');
  const Image = Object.assign(
    ({ source, recyclingKey, style, onLoad, onError, onDisplay }: any) => {
      runtime.imageEvents.set(source.uri, { onLoad, onError, onDisplay });
      const frame = Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
      return createElement('img', {
        src: source.uri,
        'data-cache-key': source.cacheKey,
        'data-recycling-key': recyclingKey,
        'data-width': frame.width,
        'data-height': frame.height,
      });
    },
    {
      clearMemoryCache: () => runtime.clearMemoryCache(),
      clearDiskCache: () => runtime.clearDiskCache(),
    },
  );
  return { Image };
});
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }), useFocusEffect: vi.fn(),
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {}, setOptions: () => undefined }),
  useIsFocused: () => true,
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'offline', connectionEpoch: 0, getPresenceAvailability: () => false, invoke: vi.fn(), openLink: vi.fn() }),
  subscribeRemoteBotChanges: () => () => {},
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: any) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = new Proxy({}, { get: () => '#777777' });
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors, mode: 'light' }), useThemedStyles: (make: any) => make(colors) };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text, MAX_FONT_SIZE_MULTIPLIER: 2 }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({
  accountGeneration: runtime.accountGeneration,
  ...(runtime.userId !== undefined ? { user: runtime.userId ? { id: runtime.userId } : null } : {}),
}) }));
vi.mock('@/session/usePluginResultCard', () => ({ usePluginResultCard: () => ({}), useSessionPluginResource: () => ({ title: 'Art' }) }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: vi.fn() }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/expandedBlockMemory', () => ({ useFoldableExpandedState: () => [false, vi.fn()] }));
vi.mock('@/platform/chrome', () => ({ NativePullDownMenu: () => null, showActionMenu: vi.fn(), usesNativePullDownMenu: () => false, usesSystemActionMenu: () => false }));
vi.mock('@/session/MobileComposerInputRow', () => ({ MobileComposerInputRow: () => null, MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT: 0, MOBILE_COMPOSER_CONTROL_SIZE: 44 }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/mermaidWebView', () => ({ MermaidDiagram: () => null }));
vi.mock('@/session/mathWebView', () => ({ MathFormulaWebView: () => null }));
vi.mock('@/session/mediaPlayerWebView', () => ({ RemoteMediaPlayerWebView: () => null }));
vi.mock('@/session/MarkdownBlockContent', () => ({ MarkdownBlockContent: () => null }));
vi.mock('@/session/MessageActionSheet', () => ({ MessageActionSheet: () => null }));
vi.mock('@/session/AuthorizationMessageCard', () => ({ AuthorizationMessageCard: () => null }));
vi.mock('@/session/CompanionMessageActions', () => ({ CompanionMessageActions: () => null }));
vi.mock('@/session/CompanionMessageCard', () => ({ CompanionMessageCard: () => null }));
vi.mock('@/session/PendingSendBubble', () => ({ PendingSendBubble: () => null }));
vi.mock('@/session/messageActions', async (original) => ({ ...(await original<object>()), copyMessageText: vi.fn(), writeClipboardText: vi.fn() }));
vi.mock('@/platform/gestureHandler', async () => {
  const { View } = await import('react-native');
  const make = (): any => new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : () => make()) });
  return {
    GestureHandlerRootView: View,
    GestureDetector: ({ children }: { children: unknown }) => children,
    Gesture: { Pan: make, Pinch: make, Tap: make, Exclusive: make, Simultaneous: make },
  };
});
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  const native = await import('react-native');
  return {
    default: { View: native.View, createAnimatedComponent: (component: unknown) => component },
    useSharedValue: (initial: number) => useRef({ value: initial }).current,
    useAnimatedStyle: (calculate: () => unknown) => ({ get current() { return calculate(); } }),
    runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
    cancelAnimation: () => undefined,
    withTiming: (target: number) => target,
    withSpring: (target: number) => target,
    withDecay: () => 0,
  };
});

import { BotGroupMessageAttachments } from '@/session/BotGroupMessageAttachments';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { MessageListVisibility, MessageListVisibilityContext } from '@/session/messageListVisibility';
import {
  __testing as mediaCacheTesting,
  setCachedServerMedia,
  forgetChatServerMediaRoom,
} from '@/chat/chatServerMediaCache';
import {
  __testing as authOwnerTesting,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  attachmentIntrinsicSizeCache,
  clearAttachmentIntrinsicSizes,
} from '@/session/attachmentIntrinsicSizeCache';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount()); root = undefined; host?.remove(); host = undefined;
  vi.useRealTimers();
});
beforeEach(() => {
  runtime.accountGeneration = 1;
  runtime.userId = undefined;
  runtime.alerts = [];
  runtime.imageEvents.clear();
  runtime.clearMemoryCache.mockClear();
  runtime.clearDiskCache.mockClear();
  openBrowserAsync.mockClear();
  authOwnerTesting.reset();
  mediaCacheTesting.reset();
  clearAttachmentIntrinsicSizes();
});

const signedImageUrl = 'https://chat.example.invalid/media/group-picture.png?signature=placeholder';
const serverAttachment: BotGroupAttachment = { id: 'media-1', name: '1.png', category: 'file', mimeType: '', size: 0, url: null, path: null };

async function render(props: Partial<Parameters<typeof BotGroupMessageAttachments>[0]>, visibility?: MessageListVisibility) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(MessageListVisibilityContext.Provider, { value: visibility ?? null }, createElement(BotGroupMessageAttachments, {
    messageId: 'message-1', align: 'right', attachments: [serverAttachment],
    onResolveRemoteMedia: vi.fn<ResolveRemoteMediaFn>(), ...props,
  }))));
  return host;
}

const click = (element: Element | null | undefined) => act(async () => { (element as HTMLElement).click(); });
const loadFailedKey = 'message.lightbox.loadFailed';

describe('Chat Server group image attachments (#5875)', () => {
  it.each(['prepare', 'share'])('reports an image %s failure once and leaves the group image available to retry', async stageName => {
    const { downloadRemoteMediaShareTemp } = await import('@/session/remoteMediaDiskCacheExpo');
    const { shareAsync } = await import('expo-sharing');
    const stage = vi.mocked(downloadRemoteMediaShareTemp).mockReset().mockResolvedValue('file:///cache/share/1.png');
    const share = vi.mocked(shareAsync).mockReset().mockResolvedValue(undefined);
    if (stageName === 'prepare') stage.mockResolvedValueOnce(null);
    else share.mockRejectedValueOnce(new Error('system share unavailable'));
    const resolveServerMedia = vi.fn(async () => ({ ...serverAttachment, category: 'image' as const, url: signedImageUrl }));
    const container = await render({ resolveServerMedia });
    await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
    act(() => runtime.imageEvents.get(signedImageUrl)!.onLoad?.({ source: { width: 1200, height: 900 } }));
    const button = container.querySelector('[data-testid="message.imageLightboxShareButton"]');
    await click(button);
    expect(stage).toHaveBeenCalledOnce();
    expect(share).toHaveBeenCalledTimes(stageName === 'prepare' ? 0 : 1);
    expect(runtime.alerts).toHaveLength(1);
    expect(runtime.alerts[0][0]).toBe('files.browser.shareFailed');
    await click(button);
    expect(stage).toHaveBeenCalledTimes(2);
    expect(share).toHaveBeenCalledTimes(stageName === 'prepare' ? 1 : 2);
    expect(runtime.alerts).toHaveLength(1);
    expect(container.querySelector('[data-testid="message.imageLightbox"]')).not.toBeNull();
  });

  it('loads only visible messages and preserves loaded previews when scrolling back', async () => {
    const visibility = new MessageListVisibility();
    const resolveServerMedia = vi.fn(async () => ({ ...serverAttachment, category: 'image' as const, url: signedImageUrl }));
    const container = await render({ resolveServerMedia }, visibility);
    expect(resolveServerMedia).not.toHaveBeenCalled();
    expect(container.querySelector('img')).toBeNull();
    await act(async () => visibility.update([{ key: 'message-1', isViewable: true }]));
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);
    await act(async () => visibility.update([]));
    await act(async () => visibility.update([{ key: 'message-1', isViewable: true }]));
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);
  });

  it('keeps a multi-image history offscreen while loading the latest row, then authorizes again on tap', async () => {
    const visibility = new MessageListVisibility();
    const resolveServerMedia = vi.fn(async (id: string) => ({ ...serverAttachment, id, category: 'image' as const, url: `${signedImageUrl}#${id}` }));
    const container = await render({}, visibility);
    await act(async () => root!.render(createElement(MessageListVisibilityContext.Provider, { value: visibility },
      ...['history', 'latest'].map((messageId) => createElement(BotGroupMessageAttachments, {
        key: messageId, messageId, align: 'right', resolveServerMedia, onResolveRemoteMedia: vi.fn(),
        attachments: (messageId === 'history' ? ['old-1', 'old-2'] : ['latest']).map((id) => ({ ...serverAttachment, id })),
      })),
    )));
    expect(resolveServerMedia).not.toHaveBeenCalled();
    await act(async () => visibility.update([{ key: 'latest', isViewable: true }]));
    expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['latest']);
    expect(container.querySelectorAll('img')).toHaveLength(1);
    await act(async () => visibility.update([{ key: 'history', isViewable: true }]));
    expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['latest', 'old-1', 'old-2']);
    expect(container.querySelectorAll('img')).toHaveLength(3);
    await click(container.querySelector(`img[src="${signedImageUrl}#old-2"]`)?.closest('[data-testid="message.mediaPreviewButton"]'));
    expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['latest', 'old-1', 'old-2', 'old-2']);
    expect(container.querySelector('[data-testid="message.imageLightbox"] img')?.getAttribute('src')).toBe(`${signedImageUrl}#old-2`);
  });

  it('shows an authorized HTTPS image in the real lightbox, re-authorizing on every tap', async () => {
    const resolveServerMedia = vi.fn(async (id: string): Promise<BotGroupAttachment> => ({
      id, name: '1.png', category: 'image', mimeType: 'image/png', size: 10, url: signedImageUrl, path: null,
    }));
    const container = await render({ resolveServerMedia });
    expect(container.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);
    expect(container.querySelector('[data-testid="message.imageLightbox"]')).toBeNull();
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);

    await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
    expect(resolveServerMedia).toHaveBeenCalledWith('media-1',
      expect.any(AbortSignal),
    );
    const viewer = container.querySelector('[data-testid="message.imageLightbox"]');
    expect(viewer?.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);
    expect(container.textContent).not.toContain(loadFailedKey);
    act(() => runtime.imageEvents.get(signedImageUrl)!.onLoad?.({ source: { width: 1200, height: 900 } }));
    expect(container.textContent).not.toContain(loadFailedKey);

    await click(container.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
    expect(container.querySelector('[data-testid="message.imageLightbox"]')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);

    await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[data-testid="message.imageLightbox"] img')?.getAttribute('src')).toBe(signedImageUrl);
  });

  it('refreshes a failed native preview once, then repairs the list on an explicit tap', async () => {
    const refreshedUrl = `${signedImageUrl}&refreshed=1`;
    const tappedUrl = `${signedImageUrl}&refreshed=2`;
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: signedImageUrl })
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: refreshedUrl })
      .mockResolvedValue({ ...serverAttachment, category: 'image', url: tappedUrl });
    const container = await render({ resolveServerMedia });
    await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(refreshedUrl);
    await act(async () => runtime.imageEvents.get(refreshedUrl)!.onError?.());
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="message.mediaThumbFallback"]')).not.toBeNull();
    await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
    await click(container.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(tappedUrl);
    expect(runtime.alerts).toEqual([]);
  });

  it('retries the same signed URL after a transient native failure', async () => {
    const resolveServerMedia = vi.fn(async () => ({ ...serverAttachment, category: 'image' as const, url: signedImageUrl }));
    const container = await render({ resolveServerMedia });
    await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);
    await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img')).toBeNull();
  });

  it('defers native-error refresh offscreen and ignores its late result after leaving', async () => {
    const visibility = new MessageListVisibility();
    visibility.update([{ key: 'message-1', isViewable: true }]);
    let finishRefresh!: (value: BotGroupAttachment) => void;
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: signedImageUrl })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));
    const container = await render({ resolveServerMedia }, visibility);
    await act(async () => visibility.update([]));
    await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    await act(async () => visibility.update([{ key: 'message-1', isViewable: true }]));
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    await act(async () => visibility.update([]));
    await act(async () => finishRefresh({ ...serverAttachment, category: 'image', url: `${signedImageUrl}&late=1` }));
    expect(container.querySelector('img')).toBeNull();
  });

  it.each(['late-success', 'late-failure', 'already-failed'])('keeps the tapped preview before initial authorization completes (%s)', async (outcome) => {
    let finishInitial!: (value: BotGroupAttachment) => void;
    let failInitial!: (error: Error) => void;
    const tappedUrl = `${signedImageUrl}&tap=initial`;
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockImplementationOnce(() => new Promise((resolve, reject) => { finishInitial = resolve; failInitial = reject; }))
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: tappedUrl });
    const container = await render({ resolveServerMedia });
    try {
      if (outcome === 'already-failed') await act(async () => failInitial(new Error('initial failed')));
      await click(container.querySelector('[data-testid="message.filePreviewButton"]'));
      await click(container.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
      expect(container.querySelector('img')?.getAttribute('src')).toBe(tappedUrl);
    } finally {
      await act(async () => {
        if (outcome === 'late-success') finishInitial({ ...serverAttachment, category: 'image', url: `${signedImageUrl}&older=1` });
        else failInitial(new Error('initial failed'));
      });
    }
    expect(container.querySelector('img')?.getAttribute('src')).toBe(tappedUrl);
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer tapped image retry queued when its initial authorization fails late', async () => {
    let failInitial!: (error: Error) => void;
    const finishNeighbours: Array<(value: BotGroupAttachment) => void> = [];
    const tappedUrl = `${signedImageUrl}&tap=initial`;
    const refreshedUrl = `${signedImageUrl}&retry=initial`;
    let targetCalls = 0;
    const resolveServerMedia = vi.fn((id: string): Promise<BotGroupAttachment> => {
      if (id !== serverAttachment.id) return new Promise((resolve) => finishNeighbours.push(resolve));
      targetCalls++;
      if (targetCalls === 1) return new Promise((_resolve, reject) => { failInitial = reject; });
      return Promise.resolve({ ...serverAttachment, category: 'image', url: targetCalls === 2 ? tappedUrl : refreshedUrl });
    });
    const container = await render({ resolveServerMedia,
      attachments: [serverAttachment, ...['neighbour-1', 'neighbour-2'].map((id) => ({ ...serverAttachment, id }))] });
    try {
      await click(container.querySelector('[data-testid="message.filePreviewButton"]'));
      await click(container.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
      await act(async () => runtime.imageEvents.get(tappedUrl)!.onError?.());
      expect(targetCalls).toBe(2);
      await act(async () => failInitial(new Error('older request failed')));
      expect(targetCalls).toBe(3);
      expect(container.querySelector('img')?.getAttribute('src')).toBe(refreshedUrl);
    } finally {
      failInitial(new Error('cleanup'));
      await act(async () => finishNeighbours.forEach((finish, index) => finish({ ...serverAttachment, id: `neighbour-${index + 1}` })));
    }
  });

  it('does not let a late automatic refresh replace a newer explicit authorization', async () => {
    let finishRefresh!: (value: BotGroupAttachment) => void;
    const tappedUrl = `${signedImageUrl}&tap=1`;
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: signedImageUrl })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }))
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: tappedUrl });
    const container = await render({ resolveServerMedia });
    await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
    await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
    await act(async () => finishRefresh({ ...serverAttachment, category: 'image', url: `${signedImageUrl}&late=1` }));
    await click(container.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(tappedUrl);
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
  });

  it('reloads only the failed image and preserves its loaded neighbour', async () => {
    const neighbour = { ...serverAttachment, id: 'media-2', name: '2.png' };
    const neighbourUrl = `${signedImageUrl}&neighbour=1`;
    const resolveServerMedia = vi.fn(async (id: string) => ({
      ...serverAttachment, id, category: 'image' as const,
      url: id === neighbour.id ? neighbourUrl : signedImageUrl,
    }));
    const container = await render({ resolveServerMedia, attachments: [serverAttachment, neighbour] });
    const loadedNeighbour = container.querySelector(`img[src="${neighbourUrl}"]`);
    await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
    expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['media-1', 'media-2', 'media-1']);
    expect(container.querySelector(`img[src="${signedImageUrl}"]`)).not.toBeNull();
    expect(container.querySelector(`img[src="${neighbourUrl}"]`)).toBe(loadedNeighbour);
  });

  it('does not abort a neighbouring pending authorization when retrying one failed image', async () => {
    let finishNeighbour!: (value: BotGroupAttachment) => void;
    let neighbourSignal: AbortSignal | undefined;
    const resolveServerMedia = vi.fn(async (id: string, signal?: AbortSignal) => {
      if (id === 'neighbour') {
        neighbourSignal = signal;
        return new Promise<BotGroupAttachment>((resolve) => { finishNeighbour = resolve; });
      }
      return { ...serverAttachment, category: 'image' as const, url: signedImageUrl };
    });
    const container = await render({ resolveServerMedia, attachments: [serverAttachment, { ...serverAttachment, id: 'neighbour' }] });
    try {
      await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
      expect(neighbourSignal?.aborted).toBe(false);
      expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['media-1', 'neighbour', 'media-1']);
      expect(container.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);
    } finally {
      await act(async () => finishNeighbour({ ...serverAttachment, id: 'neighbour', category: 'image', url: `${signedImageUrl}&neighbour=1` }));
    }
  });

  it('keeps cloud transcript media tap-only, including after returning from the viewer', async () => {
    const resolveServerMedia = vi.fn(async () => ({ ...serverAttachment, category: 'image' as const, url: signedImageUrl }));
    const container = await render({ resolveServerMedia, previewServerImages: false });
    expect(resolveServerMedia).not.toHaveBeenCalled();
    expect(container.querySelector('img')).toBeNull();
    await click(container.querySelector('[data-testid="message.filePreviewButton"]'));
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="message.imageLightbox"] img')?.getAttribute('src')).toBe(signedImageUrl);
    await click(container.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
    expect(container.querySelector('img')).toBeNull();
    await click(container.querySelector('[data-testid="message.filePreviewButton"]'));
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
  });

  it("opens an authorized PDF in the common viewer without sending its URL to another browser", async () => {
    const fileUrl = 'https://chat.example.invalid/media/report.pdf?signature=placeholder';
    const resolveServerMedia = vi.fn(async (id: string): Promise<BotGroupAttachment> => ({
      id, name: 'report.pdf', category: 'file', mimeType: 'application/pdf', size: 10, url: fileUrl, path: null,
    }));
    const container = await render({ resolveServerMedia, attachments: [{ ...serverAttachment, name: 'report.pdf' }] });
    await click(container.querySelector('[data-testid^="message.filePreviewButton"]'));
    expect(openBrowserAsync).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="preview.header"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("report.pdf");
    expect(container.querySelector('[data-testid="message.imageLightbox"]')).toBeNull();
  });

  it('keeps failed preview authorization retryable on tap without showing a background alert', async () => {
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ...serverAttachment, category: 'image', mimeType: 'image/png', url: signedImageUrl });
    const container = await render({ resolveServerMedia });
    expect(runtime.alerts).toEqual([]);
    expect(container.querySelector('img')).toBeNull();
    await click(container.querySelector('[data-testid="message.filePreviewButton"]'));
    expect(container.querySelector('[data-testid="message.imageLightbox"] img')?.getAttribute('src')).toBe(signedImageUrl);
  });

  it('cancels queued offscreen previews and does not mount late image results', async () => {
    const visibility = new MessageListVisibility();
    visibility.update([{ key: 'message-1', isViewable: true }]);
    const pending: Array<(value: BotGroupAttachment) => void> = [];
    const resolveServerMedia = vi.fn(() => new Promise<BotGroupAttachment>((resolve) => pending.push(resolve)));
    const attachments = Array.from({ length: 4 }, (_, index) => ({ ...serverAttachment, id: `media-${index}` }));
    const container = await render({ resolveServerMedia, attachments }, visibility);
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
    await act(async () => visibility.update([]));
    await act(async () => pending.forEach((resolve) => resolve({ ...serverAttachment, category: 'image', url: signedImageUrl })));
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
    expect(container.querySelector('img')).toBeNull();
  });

  it.each(['message', 'account'])('aborts old preview jobs and frees slots before stale requests settle (%s)', async (change) => {
    const signals: Array<AbortSignal | undefined> = [];
    const finishes: Array<(value: BotGroupAttachment) => void> = [];
    const oldResolver = vi.fn((_id: string, signal?: AbortSignal) => {
      signals.push(signal); return new Promise<BotGroupAttachment>((resolve) => finishes.push(resolve));
    });
    const container = await render({ resolveServerMedia: oldResolver,
      attachments: Array.from({ length: 4 }, (_, n) => ({ ...serverAttachment, id: `old-${n}` })) });
    expect(oldResolver).toHaveBeenCalledTimes(3);
    const nextUrl = `${signedImageUrl}&next=1`;
    const nextResolver = vi.fn(async () => ({ ...serverAttachment, category: 'image' as const, url: nextUrl }));
    if (change === 'account') runtime.accountGeneration++;
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: change === 'message' ? 'next-message' : 'message-1', align: 'right',
      attachments: [serverAttachment], onResolveRemoteMedia: vi.fn(), resolveServerMedia: nextResolver,
    })));
    try {
      expect(signals.every((signal) => signal?.aborted)).toBe(true);
      expect(nextResolver).toHaveBeenCalledTimes(1);
      expect(container.querySelector('img')?.getAttribute('src')).toBe(nextUrl);
    } finally {
      await act(async () => finishes.forEach((finish) => finish({ ...serverAttachment, category: 'image', url: signedImageUrl })));
    }
    expect(oldResolver).toHaveBeenCalledTimes(3);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(nextUrl);
  });

  it('bounds preview authorization and ignores late results when the message changes', async () => {
    const pending: Array<(value: BotGroupAttachment) => void> = [];
    const resolveServerMedia = vi.fn((id: string) => new Promise<BotGroupAttachment>((resolve) => {
      pending.push((value) => resolve({ ...value, id }));
    }));
    const attachments = Array.from({ length: 8 }, (_, index) => ({ ...serverAttachment, id: `media-${index}` }));
    const container = await render({ resolveServerMedia, attachments });
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
    await act(async () => root!.render(createElement(BotGroupMessageAttachments, {
      messageId: 'replacement', align: 'right', attachments: [], onResolveRemoteMedia: vi.fn(), resolveServerMedia,
    })));
    await act(async () => pending.forEach((resolve) => resolve({ ...serverAttachment, category: 'image', url: signedImageUrl })));
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
    expect(container.querySelector('img')).toBeNull();
  });

  it('reuses cached preview URL, stable cacheKey and intrinsic dimensions across unmount/remount with zero duplicate requests', async () => {
    runtime.userId = 'user-1';
    setMobileAuthOwner('user-1', 'global');
    const resolveServerMedia = vi.fn(async () => ({
      ...serverAttachment, category: 'image' as const, url: signedImageUrl,
    }));
    const first = await render({ roomId: 'room-1', resolveServerMedia });
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    const firstImg = first.querySelector('img')!;
    const stableCacheKey = firstImg.getAttribute('data-cache-key');
    expect(stableCacheKey).toBeTruthy();
    expect(firstImg.getAttribute('data-recycling-key')).toBe(stableCacheKey);
    act(() => runtime.imageEvents.get(signedImageUrl)!.onLoad?.({ source: { width: 800, height: 400 } }));
    expect(attachmentIntrinsicSizeCache.get(stableCacheKey!)).toEqual({ width: 800, height: 400 });

    act(() => root!.unmount());
    root = undefined;
    host!.remove();
    host = undefined;

    const remounted = await render({ roomId: 'room-1', resolveServerMedia });
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    const remountedImg = remounted.querySelector('img')!;
    expect(remountedImg.getAttribute('src')).toBe(signedImageUrl);
    expect(remountedImg.getAttribute('data-cache-key')).toBe(stableCacheKey);
    expect(remountedImg.getAttribute('data-recycling-key')).toBe(stableCacheKey);
    expect(remountedImg.parentElement?.style.height).not.toBe('180px');
    expect(Number(remountedImg.parentElement?.getAttribute('data-width') ?? 0) || attachmentIntrinsicSizeCache.get(stableCacheKey!)?.width).toBe(800);
  });

  it('waits for visibility before mounting a cached image', async () => {
    const cached = { ...serverAttachment, category: 'image' as const, url: signedImageUrl };
    setCachedServerMedia('gen:1', 'room-1', cached);
    const visibility = new MessageListVisibility();
    const resolveServerMedia = vi.fn(async () => cached);
    const container = await render({ roomId: 'room-1', resolveServerMedia }, visibility);
    expect(container.querySelector('img')).toBeNull();
    await act(async () => visibility.update([{ key: 'message-1', isViewable: true }]));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(signedImageUrl);
    expect(resolveServerMedia).not.toHaveBeenCalled();
  });

  it.each(['pending', 'failed'])('recovers a failed stale thumbnail when its renewal succeeds (retry %s)', async (retryState) => {
    const cached = { ...serverAttachment, category: 'image' as const, url: signedImageUrl };
    const renewed = { ...cached, url: signedImageUrl + '&renewed=1' };
    setCachedServerMedia('gen:1', 'room-1', cached, Date.now() - 10 * 60_000);
    let finishRenewal!: (value: BotGroupAttachment) => void;
    let failRetry!: (reason: Error) => void;
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockImplementationOnce(() => new Promise(resolve => { finishRenewal = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { failRetry = reject; }));
    const container = await render({ roomId: 'room-1', resolveServerMedia });
    await act(async () => runtime.imageEvents.get(signedImageUrl)!.onError?.());
    expect(container.querySelector('[data-testid="message.mediaThumbFallback"]')).not.toBeNull();
    if (retryState === 'failed') await act(async () => failRetry(new Error('offline')));
    await act(async () => finishRenewal(renewed));
    if (retryState === 'pending') await act(async () => failRetry(new Error('offline')));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(renewed.url);
  });

  it('renews an expired presigned URL on remount while preserving the stable cacheKey and intrinsic size', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T12:00:00.000Z'));
    runtime.userId = 'user-1';
    setMobileAuthOwner('user-1', 'global');
    const urlV1 = 'https://chat.example.invalid/media/1.png?X-Amz-Date=20261126T120000Z&X-Amz-Expires=180&sig=v1';
    const urlV2 = 'https://chat.example.invalid/media/1.png?X-Amz-Date=20261126T120230Z&X-Amz-Expires=180&sig=v2';
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: urlV1 })
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: urlV2 });

    const first = await render({ roomId: 'room-1', resolveServerMedia });
    const cacheKey1 = first.querySelector('img')?.getAttribute('data-cache-key');
    expect(cacheKey1).toBeTruthy();
    act(() => runtime.imageEvents.get(urlV1)!.onLoad?.({ source: { width: 640, height: 320 } }));
    expect(attachmentIntrinsicSizeCache.get(cacheKey1!)).toEqual({ width: 640, height: 320 });

    act(() => root!.unmount());
    root = undefined;
    host!.remove();
    host = undefined;

    vi.advanceTimersByTime(150_000);

    const renewed = await render({ roomId: 'room-1', resolveServerMedia });
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    const renewedImg = renewed.querySelector('img')!;
    expect(renewedImg.getAttribute('src')).toBe(urlV2);
    expect(renewedImg.getAttribute('data-cache-key')).toBe(cacheKey1);
    expect(attachmentIntrinsicSizeCache.get(cacheKey1!)).toEqual({ width: 640, height: 320 });
  });

  it('clears cached previews, intrinsic sizes and native image caches on room revocation and account switch', async () => {
    runtime.userId = 'user-1';
    setMobileAuthOwner('user-1', 'global');
    const url1 = `${signedImageUrl}&v=1`;
    const url2 = `${signedImageUrl}&v=2`;
    const url3 = `${signedImageUrl}&v=3`;
    const resolveServerMedia = vi.fn<() => Promise<BotGroupAttachment>>()
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: url1 })
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: url2 })
      .mockResolvedValueOnce({ ...serverAttachment, category: 'image', url: url3 });

    const first = await render({ roomId: 'room-1', resolveServerMedia });
    const keyBeforeRevoke = first.querySelector('img')!.getAttribute('data-cache-key')!;
    act(() => runtime.imageEvents.get(url1)!.onLoad?.({ source: { width: 500, height: 250 } }));
    expect(attachmentIntrinsicSizeCache.has(keyBeforeRevoke)).toBe(true);

    await act(async () => { forgetChatServerMediaRoom('room-1'); });
    expect(first.querySelector('img')).toBeNull();
    expect(attachmentIntrinsicSizeCache.has(keyBeforeRevoke)).toBe(false);
    expect(runtime.clearMemoryCache).toHaveBeenCalledTimes(1);
    expect(runtime.clearDiskCache).toHaveBeenCalledTimes(1);

    act(() => root!.unmount());
    root = undefined;
    host!.remove();
    host = undefined;

    const rejoined = await render({ roomId: 'room-1', resolveServerMedia });
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    const keyAfterRejoin = rejoined.querySelector('img')!.getAttribute('data-cache-key')!;
    expect(keyAfterRejoin).not.toBe(keyBeforeRevoke);
    expect(rejoined.querySelector('img')?.getAttribute('src')).toBe(url2);

    act(() => root!.unmount());
    root = undefined;
    host!.remove();
    host = undefined;
    runtime.userId = 'user-2';
    runtime.accountGeneration++;
    setMobileAuthOwner('user-2', 'global');
    expect(runtime.clearMemoryCache).toHaveBeenCalledTimes(2);
    expect(runtime.clearDiskCache).toHaveBeenCalledTimes(2);

    const switched = await render({ roomId: 'room-1', resolveServerMedia });
    expect(resolveServerMedia).toHaveBeenCalledTimes(3);
    expect(switched.querySelector('img')?.getAttribute('src')).toBe(url3);
    expect(switched.querySelector('img')?.getAttribute('data-cache-key')).not.toBe(keyAfterRejoin);
  });

  it('drops in-flight preview authorization if the room loses access before it settles', async () => {
    runtime.userId = 'user-1';
    setMobileAuthOwner('user-1', 'global');
    let finish!: (value: BotGroupAttachment) => void;
    const resolveServerMedia = vi.fn(() => new Promise<BotGroupAttachment>((resolve) => { finish = resolve; }));

    const container = await render({ roomId: 'room-1', resolveServerMedia });
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);

    await act(async () => { forgetChatServerMediaRoom('room-1'); });
    await act(async () => { finish({ ...serverAttachment, category: 'image', url: signedImageUrl }); });
    expect(container.querySelector('img')).toBeNull();
    expect(mediaCacheTesting.size()).toBe(0);
  });

  it('never reads or populates the preview cache when previewServerImages is false', async () => {
    runtime.userId = 'user-1';
    setMobileAuthOwner('user-1', 'global');
    const resolveServerMedia = vi.fn(async () => ({
      ...serverAttachment, category: 'image' as const, url: signedImageUrl,
    }));
    await render({ roomId: 'room-1', resolveServerMedia });
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    act(() => root!.unmount());
    root = undefined;
    host!.remove();
    host = undefined;

    const cloud = await render({ roomId: 'room-1', resolveServerMedia, previewServerImages: false });
    expect(cloud.querySelector('img')).toBeNull();
    expect(resolveServerMedia).toHaveBeenCalledTimes(1);
    await click(cloud.querySelector('[data-testid="message.filePreviewButton"]'));
    expect(resolveServerMedia).toHaveBeenCalledTimes(2);
    await click(cloud.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
    expect(cloud.querySelector('img')).toBeNull();
  });
});

describe('computer-hosted group image attachments', () => {
  it.each(['cindy-media://blobs/aa11bb22.png', 'xdt-image://cache/group-picture.png'])(
    'still fetches %s from the computer for the real lightbox',
    async (mediaUrl) => {
      const originalUrl = 'file:///cache/group-picture-original.png';
      const resolveMedia = vi.fn<ResolveRemoteMediaFn>(async (media) => ({
        url: media.thumbnail ? 'https://example.invalid/thumbnail.png' : originalUrl,
        previewable: true, mimeType: 'image/png', ossKey: 'group-picture', size: 10, expiresAt: '',
      }));
      const container = await render({
        onResolveRemoteMedia: resolveMedia,
        attachments: [{ id: 'local', name: 'group-picture.png', category: 'image', mimeType: 'image/png', size: 10, url: mediaUrl, path: null }],
      });
      await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
      expect(resolveMedia).toHaveBeenCalledWith(expect.objectContaining({ url: mediaUrl, previewable: false }), expect.anything());
      expect(resolveMedia).toHaveBeenCalledWith(expect.not.objectContaining({ thumbnail: true }), expect.anything());
      const viewer = container.querySelector('[data-testid="message.imageLightbox"]');
      expect(viewer?.querySelector(`img[src="${originalUrl}"]`)).not.toBeNull();
      expect(container.textContent).not.toContain(loadFailedKey);
    },
  );
});

it('authorizes the selected attachment only, skips unavailable items and keeps duplicate names distinct', async () => {
  const attachments = [
    { ...serverAttachment, id: 'first', name: 'same.png' },
    { ...serverAttachment, id: 'blocked', name: 'busy.png', state: 'unavailable' as const },
    { ...serverAttachment, id: 'report', name: 'report.pdf' },
    { ...serverAttachment, id: 'last', name: 'same.png' },
  ];
  const resolveServerMedia = vi.fn(async (id: string) => ({
    ...attachments.find(item => item.id === id)!, url: 'https://chat.example.invalid/' + id,
    category: id === 'report' ? 'file' as const : 'image' as const, mimeType: id === 'report' ? 'application/pdf' : 'image/png',
  }));
  const container = await render({ attachments, resolveServerMedia, previewServerImages: false });
  const viewer = () => container.querySelector('[data-testid="message.imageLightbox"]')!;
  const title = () => viewer().querySelector('[data-testid="preview.position"]')?.textContent;
  const move = (direction: string) => click(viewer().querySelector('[data-testid="preview.' + direction + '"]'));
  await click(container.querySelector('[data-testid="message.filePreviewButton.pdf"]'));
  expect(title()).toBe('2 / 3');
  expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['report']);
  await move('next');
  expect(title()).toBe('3 / 3');
  expect(viewer().querySelector('img')?.getAttribute('src')).toBe('https://chat.example.invalid/last');
  await move('previous');
  await move('previous');
  expect(title()).toBe('1 / 3');
  expect(resolveServerMedia.mock.calls.map(([id]) => id)).toEqual(['report', 'last', 'report', 'first']);
});

describe('group image open timing', () => {
  const imageAttachment = (overrides: Partial<BotGroupAttachment> = {}): BotGroupAttachment => ({
    ...serverAttachment, ...overrides, category: 'image', mimeType: 'image/png', size: 10, url: signedImageUrl,
  });
  const capture = () => {
    const events: Array<Record<string, unknown>> = [];
    setMobileDebugSink((_level, _scope, args) => {
      if (args[0] === 'message image open') events.push(args[1] as Record<string, unknown>);
    });
    return events;
  };

  it('times a tapped group image once until it actually displays, without restarting on rerender', async () => {
    vi.useFakeTimers();
    const events = capture();
    const resolveServerMedia = vi.fn(async (id: string) => imageAttachment({ id }));
    try {
      const container = await render({ resolveServerMedia });
      expect(events).toEqual([]);
      await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ stage: 'tap', elapsedMs: 0 });
      const openId = events[0].openId;
      act(() => vi.advanceTimersByTime(120));
      await act(async () => root!.render(createElement(MessageListVisibilityContext.Provider, { value: null },
        createElement(BotGroupMessageAttachments, {
          messageId: 'message-1', align: 'left', attachments: [serverAttachment],
          onResolveRemoteMedia: vi.fn<ResolveRemoteMediaFn>(), resolveServerMedia,
        }),
      )));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ stage: 'tap', openId, elapsedMs: 0 });
      act(() => vi.advanceTimersByTime(80));
      const image = runtime.imageEvents.get(signedImageUrl);
      expect(image?.onDisplay).toBeTypeOf('function');
      expect(events).toHaveLength(1);
      act(() => image!.onDisplay!());
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ stage: 'full', openId, elapsedMs: 200, displayMs: 200 });
      expect(JSON.stringify(events)).not.toContain('photo.png');
      expect(JSON.stringify(events)).not.toContain('chat.example.invalid');
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('records an early close and the next open as separate timers', async () => {
    const events = capture();
    const resolveServerMedia = vi.fn(async (id: string) => imageAttachment({ id, name: 'photo.png' }));
    try {
      const container = await render({ resolveServerMedia });
      await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
      expect(events.map(event => event.stage)).toEqual(['tap']);
      await click(container.querySelector('[data-testid="message.imageLightboxCloseButton"]'));
      expect(events.map(event => event.stage)).toEqual(['tap', 'left']);
      await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
      const taps = events.filter(event => event.stage === 'tap');
      expect(taps).toHaveLength(2);
      expect(taps[1].openId).not.toBe(taps[0].openId);
      expect(events.find(event => event.stage === 'left')?.openId).toBe(taps[0].openId);
      act(() => runtime.imageEvents.get(signedImageUrl)!.onDisplay!());
      const full = events.find(event => event.stage === 'full');
      expect(full).toMatchObject({ openId: taps[1].openId });
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('times a group image preview served from cache from tap to display', async () => {
    vi.useFakeTimers();
    const events = capture();
    setCachedServerMedia('gen:1', 'room-1', imageAttachment());
    const resolveServerMedia = vi.fn(async (id: string) => imageAttachment({ id }));
    try {
      const container = await render({ roomId: 'room-1', resolveServerMedia });
      expect(resolveServerMedia).not.toHaveBeenCalled();
      await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
      act(() => runtime.imageEvents.get(signedImageUrl)!.onDisplay!());
      expect(events.map(event => event.stage)).toEqual(['tap', 'full']);
      expect(events[1]).toMatchObject({ openId: events[0].openId, elapsedMs: 0, displayMs: 0 });
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('records display failure from the lightbox', async () => {
    const events = capture();
    const resolveServerMedia = vi.fn(async (id: string) => imageAttachment({ id }));
    try {
      const container = await render({ resolveServerMedia });
      await click(container.querySelector('[data-testid="message.mediaPreviewButton"]'));
      await act(async () => {
        runtime.imageEvents.get(signedImageUrl)!.onError?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(events.map(event => event.stage)).toEqual(['tap', 'failed']);
      expect(events[1].openId).toBe(events[0].openId);
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it.each([
    ['video', 'clip.mp4', 'video/mp4'],
    ['document', 'report.pdf', 'application/pdf'],
  ])('does not start image timing for %s', async (_kind, name, mimeType) => {
    const events = capture();
    const resolveServerMedia = vi.fn(async (id: string): Promise<BotGroupAttachment> => ({
      ...serverAttachment, id, name, mimeType, category: 'file', url: 'https://chat.example.invalid/media/' + name,
    }));
    try {
      const container = await render({ resolveServerMedia, previewServerImages: false,
        attachments: [{ ...serverAttachment, name }] });
      await click(container.querySelector('[data-testid^="message.filePreviewButton"]'));
      expect(events).toEqual([]);
    } finally {
      setMobileDebugSink(undefined);
    }
  });
});
